import fs from 'node:fs';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { execFailureDetails, isCommandTimeoutError } from '@agent-device/host-kit/command';
import { type Deadline, sleep } from '@agent-device/host-kit/retry';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  compileSwiftSources,
  getSwiftCacheRoot,
  isUntrustedSwiftCacheError,
  runSwiftHelper,
} from '@agent-device/host-swift/swift-cache';
import { VIDEO_VALIDATION_SCRIPT } from '@agent-device/host-swift/video-validator-source';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

import { hasPlayableWebmStructure } from './video-webm.ts';

/** Why the MP4 playability validator cannot answer. */
const VIDEO_VALIDATOR_REFUSAL_REASONS = {
  // The Swift compile is still running past the caller's wait; try the stop again.
  compileTimeout: { reason: 'video_validator_compile_timeout' },
  // The validator could not be built or run at all, so playability stays unverified.
  unavailable: { reason: 'video_validator_unavailable' },
} as const satisfies ReasonTable<'record'>;

// A cold Swift module cache makes the validator compile take over 30 s on a loaded CI runner, so a
// caller with a deadline, such as `record stop`, waits for the compile until that deadline instead.
const VALIDATOR_COMPILE_WAIT_MS = 30_000;
const VALIDATOR_RUN_TIMEOUT_MS = 10_000;

/** Validator resolutions still running, one per Swift cache root. A settled one is never kept. */
const videoValidatorResolutions = new Map<string, Promise<string>>();

/**
 * Resolves the validator executable, sharing one in-flight resolution per Swift cache root. Callers may warm it
 * without awaiting it. Every later resolution runs the cache's reuse check again, so a path is never trusted
 * after the cache directory it was judged in could have changed.
 */
export function prepareVideoValidator(host: HostEnvironment): Promise<string> {
  // The validator is a Swift helper compiled with xcrun. Elsewhere there is no toolchain to compile it, so the
  // answer is the no-toolchain one, given before the cache directory is touched or judged.
  if (process.platform !== 'darwin') {
    return Promise.reject(
      unavailableVideoValidator(
        new AppError('TOOL_MISSING', 'The video validator compiles only on macOS hosts.'),
      ),
    );
  }
  const cacheRoot = getSwiftCacheRoot(host.env);
  let resolution = videoValidatorResolutions.get(cacheRoot);
  if (!resolution) {
    resolution = compileSwiftSources({
      host,
      sources: [{ fileName: 'video-validator.swift', text: VIDEO_VALIDATION_SCRIPT }],
      cacheName: 'video-validator',
    })
      .catch((error: unknown) => {
        throw unavailableVideoValidator(error);
      })
      .finally(() => {
        if (videoValidatorResolutions.get(cacheRoot) === resolution)
          videoValidatorResolutions.delete(cacheRoot);
      });
    videoValidatorResolutions.set(cacheRoot, resolution);
  }
  return resolution;
}

export async function waitForStableFile(
  filePath: string,
  options: { pollMs?: number; attempts?: number } = {},
): Promise<void> {
  const pollMs = options.pollMs ?? 150;
  const attempts = options.attempts ?? 12;
  let previousSize: number | undefined;
  let stableCount = 0;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let currentSize = 0;
    try {
      currentSize = fs.statSync(filePath).size;
    } catch {
      currentSize = 0;
    }

    if (currentSize > 0 && currentSize === previousSize) {
      stableCount += 1;
      if (stableCount >= 2) {
        return;
      }
    } else {
      stableCount = 0;
    }

    previousSize = currentSize;
    await sleep(pollMs);
  }
}

/**
 * Whether the file is a playable video. With a `deadline`, a cold validator compile runs until the
 * deadline instead of its own fixed bound. A validator run that times out, or that the deadline
 * leaves no time for, reads as not playable, like a poll in `waitForPlayableVideo` that runs out of
 * time. A WebM
 * verdict reads only the file's structure, with no validator, so the deadline does not apply to it.
 */
export async function isPlayableVideo(
  filePath: string,
  host: HostEnvironment,
  deadline?: Deadline,
): Promise<boolean> {
  return (await videoPlayability(filePath, host, deadline)) === 'playable';
}

/**
 * {@link isPlayableVideo} with the validator run that timed out kept apart: `unknown` is a verdict
 * nobody reached, so a caller deciding whether to keep the file can retry rather than drop it.
 */
export async function videoPlayability(
  filePath: string,
  host: HostEnvironment,
  deadline?: Deadline,
): Promise<'playable' | 'unplayable' | 'unknown'> {
  const container = await readVideoContainerKind(filePath);
  if (!container) return 'unplayable';
  // AVFoundation is the MP4 semantic validator. It does not reliably load WebM on supported
  // macOS hosts, so WebM completion is established by its EBML document type + Segment marker.
  if (container === 'webm') return 'playable';
  try {
    if (deadline?.isExpired()) return 'unknown';
    const validatorPath = await waitForValidatorCompile(
      host,
      deadline?.remainingMs() ?? VALIDATOR_COMPILE_WAIT_MS,
    ).catch((error: unknown) => {
      if (
        error instanceof AppError &&
        error.cause instanceof AppError &&
        error.cause.code === 'TOOL_MISSING'
      )
        return undefined;
      throw error;
    });
    // Without compiler-launch tooling, MP4 completion relies on the container check.
    if (!validatorPath) return 'playable';
    const runTimeoutMs = Math.min(
      VALIDATOR_RUN_TIMEOUT_MS,
      deadline?.remainingMs() ?? VALIDATOR_RUN_TIMEOUT_MS,
    );
    // A budget with no time left reads as not playable; `runCmd` would read a timeout of 0 as none.
    if (runTimeoutMs <= 0) return 'unknown';
    const result = await runSwiftHelper(host, validatorPath, [filePath], {
      allowFailure: true,
      timeoutMs: runTimeoutMs,
    }).catch((error: unknown) => {
      if (isCommandTimeoutError(error)) return undefined;
      throw error;
    });
    if (!result) return 'unknown';
    if (result.exitCode === 0) return 'playable';
    if (isSwiftVideoValidatorUnavailable(result.stderr, result.stdout)) {
      throw unavailableVideoValidator(
        new AppError('COMMAND_FAILED', result.stderr, execFailureDetails(result)),
      );
    }
    return 'unplayable';
  } catch (error) {
    if (isSwiftVideoValidatorError(error)) {
      throw unavailableVideoValidator(error);
    }
    throw error;
  }
}

async function waitForValidatorCompile(host: HostEnvironment, waitMs: number): Promise<string> {
  const outcome = await settleWithin(() => prepareVideoValidator(host), waitMs);
  if (outcome.kind === 'settled') return outcome.value;
  throw new AppError(
    'COMMAND_FAILED',
    `The video validator did not compile within ${Math.round(waitMs)}ms`,
    {
      reason: VIDEO_VALIDATOR_REFUSAL_REASONS.compileTimeout.reason,
      timeoutMs: waitMs,
      retriable: true,
      hint:
        'Run record stop again: the validator compile continues in the background, ' +
        'and the recording keeps its evidence.',
    },
  );
}

function unavailableVideoValidator(cause: unknown): AppError {
  if (
    cause instanceof AppError &&
    cause.details?.reason === VIDEO_VALIDATOR_REFUSAL_REASONS.unavailable.reason
  )
    return cause;
  // A cache the validator may not be run from keeps its own reason: the fix is the cache, not the toolchain.
  if (isUntrustedSwiftCacheError(cause)) return cause;
  const details = cause instanceof AppError ? cause.details : undefined;
  return new AppError(
    'COMMAND_FAILED',
    'The video validator is unavailable; MP4 playability could not be verified.',
    {
      ...details,
      reason: VIDEO_VALIDATOR_REFUSAL_REASONS.unavailable.reason,
      retriable: false,
      hint:
        details?.hint ??
        (isSwiftVideoValidatorUnavailable(details?.stderr ?? '', details?.stdout ?? '')
          ? 'Ensure Swift and AVFoundation are available on the daemon host, then retry record stop.'
          : 'Repair the Swift toolchain or validator executable on the daemon host, then retry record stop.'),
    },
    cause,
  );
}

function isSwiftVideoValidatorError(error: unknown): boolean {
  if (!(error instanceof AppError)) {
    return false;
  }
  if (error.code === 'TOOL_MISSING') {
    return true;
  }
  return isSwiftVideoValidatorUnavailable(
    String(error.details?.stderr ?? ''),
    String(error.details?.stdout ?? ''),
  );
}

/**
 * Polls until the file plays, for `attempts` polls or until `deadline` passes, whichever is first,
 * and resolves whether it played.
 */
export async function waitForPlayableVideo(
  filePath: string,
  options: { host: HostEnvironment; pollMs?: number; attempts?: number; deadline?: Deadline },
): Promise<boolean> {
  const pollMs = options.pollMs ?? 150;
  const attempts = options.attempts ?? 12;

  for (let attempt = 1; ; attempt += 1) {
    if (await isPlayableVideo(filePath, options.host, options.deadline)) {
      return true;
    }
    if (attempt >= attempts || options.deadline?.isExpired()) {
      return false;
    }
    await sleep(pollMs);
  }
}

function isSwiftVideoValidatorUnavailable(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return /\b(no such module ['"]AVFoundation['"]|unable to find utility ["']swiftc?["']|xcrun: error: unable to find utility ["']swiftc?["'])/i.test(
    combined,
  );
}

/**
 * The container sniff alone: `ftyp` and `moov` for MP4, the EBML segment for WebM. It reads the file and
 * spawns nothing, which is what lets a stop check a copy before it trusts it (ADR 0024 2.3).
 */
export async function hasVideoContainer(filePath: string): Promise<boolean> {
  return (await readVideoContainerKind(filePath)) !== undefined;
}

/**
 * Which video container a file actually is, sniffed from its bytes rather than its name. Callers
 * that can only decode one container ask this before they spawn a decoder, because a `.mp4` that
 * is not an MP4 and a WebM that is named well both answer differently.
 */
export async function readVideoContainerKind(
  filePath: string,
): Promise<'mp4' | 'webm' | undefined> {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size <= 0) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  if (filePath.toLowerCase().endsWith('.webm')) {
    return hasPlayableWebmStructure(filePath) ? 'webm' : undefined;
  }
  return (await isMp4Container(filePath)) ? 'mp4' : undefined;
}

// Loaded on the first validated file rather than on import: this scan is what a recording
// completion asks for, and nothing that merely imports this module should evaluate it.
async function isMp4Container(filePath: string): Promise<boolean> {
  const { findMp4Atom } = await import('./mp4-atoms.ts');
  return (
    findMp4Atom(filePath, ['ftyp']) !== undefined && findMp4Atom(filePath, ['moov']) !== undefined
  );
}
