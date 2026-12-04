import fs from 'node:fs';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import path from 'node:path';
import { Deadline } from '@agent-device/host-kit/retry';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { runSwiftHelper, compileSwiftSources } from '@agent-device/host-swift/swift-cache';
import { waitForPlayableVideo } from './video.ts';
import {
  DEFAULT_RECORDING_EXPORT_QUALITY,
  type RecordingExportQuality,
} from '@agent-device/contracts/recording';

export function getRecordingOverlaySupportWarning(
  hostPlatform: NodeJS.Platform = process.platform,
): string | undefined {
  if (hostPlatform === 'darwin') {
    return undefined;
  }
  return 'touch overlay burn-in is only available on macOS hosts; returning raw video plus gesture telemetry';
}

/**
 * `record stop` is one daemon request, which the client abandons after `record`'s 90 s envelope:
 * the caller gets "Daemon request timed out" while the daemon finishes the stop. So the overlay must
 * end well inside it. The budget starts with the stop's finalization, so the playability checks
 * before the overlay (on a cold host they compile their validator first) come out of it, as do
 * compiling the helper, its export, its exit and verifying its output; past it the stop keeps the raw video and its
 * gesture telemetry, with a warning.
 */
export const OVERLAY_BUDGET_MS = 70_000;

/** Starts the overlay budget. Call it when the stop's finalization starts, not when the overlay does. */
export function startRecordingOverlayBudget(): Deadline {
  return Deadline.fromTimeoutMs(OVERLAY_BUDGET_MS);
}

/**
 * `record overlay` composites a file the caller already holds, outside any daemon request, so no
 * request envelope bounds it. The budget only stops a helper that never finishes.
 */
export const SAVED_RECORDING_OVERLAY_BUDGET_MS = 600_000;

/** Where `record overlay` writes when the caller names no output: beside the recording it read. */
export function recordingOverlayPath(videoPath: string): string {
  const parsed = path.parse(videoPath);
  return path.join(parsed.dir, `${parsed.name}.touches${parsed.ext || '.mp4'}`);
}

/**
 * The helper's time outside its export: starting up, then verifying the composited output or
 * cancelling the export, and exiting.
 */
const HELPER_EXIT_GRACE_MS = 5_000;

async function exportProcessedVideo(params: {
  host: HostEnvironment;
  videoPath: string;
  /** Where the composited video lands. The helper never writes it directly: a failed export leaves it as it was. */
  exportPath: string;
  scriptArgs: string[];
  commandDescription: string;
  deadline: Deadline;
  budgetMs: number;
}): Promise<void> {
  const { host, videoPath, exportPath, scriptArgs, commandDescription, deadline, budgetMs } =
    params;
  const outputPath = temporarySiblingVideoPath(exportPath);
  let exportOverran = false;
  try {
    // The shipped sources, loaded only when a recording is composited.
    const { RECORDING_OVERLAY_SOURCES } =
      await import('@agent-device/host-swift/recording-swift-sources');
    const executablePath = await compileSwiftSources({
      host,
      cacheName: 'recording-overlay',
      sources: RECORDING_OVERLAY_SOURCES,
      // `runCmd` reads a timeout of 0 as none.
      timeoutMs: Math.max(1, deadline.remainingMs()),
    });
    const helperMs = deadline.remainingMs();
    const exportMs = helperMs - HELPER_EXIT_GRACE_MS;
    if (exportMs <= 0) {
      throw new AppError(
        'COMMAND_FAILED',
        `No time was left for the export within the ${budgetMs}ms budget`,
      );
    }
    try {
      await runSwiftHelper(
        host,
        executablePath,
        [
          '--input',
          videoPath,
          '--output',
          outputPath,
          ...scriptArgs,
          '--timeout-ms',
          String(Math.round(exportMs)),
        ],
        { timeoutMs: helperMs },
      );
    } catch (error) {
      exportOverran = deadline.remainingMs() <= HELPER_EXIT_GRACE_MS;
      throw error;
    }
    if (!(await waitForPlayableVideo(outputPath, { host, deadline }))) {
      exportOverran = deadline.isExpired();
      throw new AppError('COMMAND_FAILED', 'The composited video was not verified as playable');
    }
    fs.renameSync(outputPath, exportPath);
  } catch (error) {
    const description = exportOverran
      ? `${commandDescription}: the export did not finish within its ${budgetMs}ms budget; a lower --fps renders faster`
      : commandDescription;
    const cause =
      error instanceof AppError
        ? error
        : new AppError(
            'COMMAND_FAILED',
            String(error),
            undefined,
            error instanceof Error ? error : undefined,
          );
    throw new AppError(
      'COMMAND_FAILED',
      description,
      {
        ...cause.details,
        videoPath,
        script: 'recording-overlay.swift',
      },
      cause,
    );
  } finally {
    fs.rmSync(outputPath, { force: true });
  }
}

function temporarySiblingVideoPath(videoPath: string): string {
  const parsed = path.parse(videoPath);
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return path.join(parsed.dir, `.${parsed.name}.agent-device-${suffix}${parsed.ext || '.mp4'}`);
}

export async function overlayRecordingTouches(params: {
  host: HostEnvironment;
  videoPath: string;
  telemetryPath: string;
  exportQuality?: RecordingExportQuality;
  /** The caller's `--fps`; the helper renders at most this many frames a second, capped at 30. */
  fps?: number;
  targetLabel?: string;
  /** From `startRecordingOverlayBudget`, taken when the stop's finalization started. */
  deadline: Deadline;
  /** The budget `deadline` was started with, named in a timeout. Defaults to the stop's. */
  budgetMs?: number;
  /** Where the composited video lands. Defaults to `videoPath`, which `record stop` replaces. */
  outputPath?: string;
}): Promise<void> {
  const {
    videoPath,
    telemetryPath,
    exportQuality = DEFAULT_RECORDING_EXPORT_QUALITY,
    targetLabel = 'recording',
  } = params;
  await exportProcessedVideo({
    host: params.host,
    videoPath,
    exportPath: params.outputPath ?? videoPath,
    budgetMs: params.budgetMs ?? OVERLAY_BUDGET_MS,
    scriptArgs: [
      '--events',
      telemetryPath,
      '--quality',
      exportQuality,
      ...(params.fps === undefined ? [] : ['--max-fps', String(params.fps)]),
    ],
    commandDescription: `Failed to add touch overlays to the ${targetLabel}`,
    deadline: params.deadline,
  });
}

/**
 * The typed reasons `record overlay` refuses with. They stay here because only this pipeline
 * produces them; a caller branches on a reason instead of reading an error message.
 */
export const RECORDING_OVERLAY_REASONS = {
  // The host cannot composite at all: the overlay export is Apple AVFoundation tooling.
  unsupportedHost: { reason: 'recording_overlay_unsupported_host' },
  // No gesture telemetry lies beside the recording, so there is nothing to draw from.
  telemetryMissing: { reason: 'recording_overlay_telemetry_missing' },
  // The gesture telemetry beside the recording cannot be read, or is not the envelope `record stop`
  // writes.
  telemetryInvalid: { reason: 'recording_overlay_telemetry_invalid' },
  // No file is at the recording path.
  recordingMissing: { reason: 'recording_overlay_recording_missing' },
} as const satisfies ReasonTable<'record'>;

export type RecordingOverlayResult = {
  /** The video with the touches drawn into it. */
  readonly path: string;
  readonly videoPath: string;
  readonly telemetryPath: string;
  /** Gestures the telemetry holds. With none, `path` is a copy of the recording. */
  readonly gestureEventCount: number;
};

/**
 * Draws the touch overlay into a recording that `record stop` already exported, from the gesture
 * telemetry it wrote beside that recording.
 *
 * `record stop` composites inside its own request. A caller that learns only later whether a
 * recording is worth keeping stops with `--hide-touches` and composites the kept ones here, with no
 * session, device, or daemon.
 */
export async function overlaySavedRecording(params: {
  host: HostEnvironment;
  videoPath: string;
  outputPath: string;
  fps?: number;
  hostPlatform?: NodeJS.Platform;
}): Promise<RecordingOverlayResult> {
  const { host, videoPath, outputPath, hostPlatform = process.platform } = params;
  if (getRecordingOverlaySupportWarning(hostPlatform)) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Touch overlays can only be drawn on macOS hosts, which is where the overlay export runs',
      {
        reason: RECORDING_OVERLAY_REASONS.unsupportedHost.reason,
        hostPlatform,
        hint: 'Run this command on a macOS host that holds the recording and its gesture telemetry.',
      },
    );
  }
  if (!fs.existsSync(videoPath)) {
    throw new AppError('INVALID_ARGS', `record overlay found no recording at ${videoPath}`, {
      reason: RECORDING_OVERLAY_REASONS.recordingMissing.reason,
      videoPath,
    });
  }
  // Loaded here so the stop path, which imports this module, does not evaluate it.
  const { deriveRecordingTelemetryPath, parseRecordingTelemetry } = await import('./telemetry.ts');
  const telemetryPath = deriveRecordingTelemetryPath(videoPath);
  const events = parseRecordingTelemetry(readTelemetryFile(telemetryPath));
  if (!events) throw invalidTelemetryError(telemetryPath);
  const gestureEventCount = events.length;
  if (gestureEventCount === 0) {
    if (path.resolve(outputPath) !== path.resolve(videoPath))
      fs.copyFileSync(videoPath, outputPath);
  } else {
    await overlayRecordingTouches({
      host,
      videoPath,
      telemetryPath,
      outputPath,
      ...(params.fps === undefined ? {} : { fps: params.fps }),
      deadline: Deadline.fromTimeoutMs(SAVED_RECORDING_OVERLAY_BUDGET_MS),
      budgetMs: SAVED_RECORDING_OVERLAY_BUDGET_MS,
    });
  }
  return { path: outputPath, videoPath, telemetryPath, gestureEventCount };
}

function readTelemetryFile(telemetryPath: string): string {
  try {
    return fs.readFileSync(telemetryPath, 'utf8');
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new AppError(
      'INVALID_ARGS',
      missing
        ? `record overlay found no gesture telemetry at ${telemetryPath}`
        : `record overlay cannot read the gesture telemetry at ${telemetryPath}`,
      {
        reason: (missing
          ? RECORDING_OVERLAY_REASONS.telemetryMissing
          : RECORDING_OVERLAY_REASONS.telemetryInvalid
        ).reason,
        telemetryPath,
        hint: missing
          ? 'record stop writes <name>.gesture-telemetry.json beside the recording. Keep the two files together.'
          : 'Make the telemetry file record stop wrote for this recording a file this user can read.',
      },
      error instanceof Error ? error : undefined,
    );
  }
}

function invalidTelemetryError(telemetryPath: string): AppError {
  return new AppError(
    'INVALID_ARGS',
    `record overlay cannot read the gesture telemetry at ${telemetryPath}`,
    {
      reason: RECORDING_OVERLAY_REASONS.telemetryInvalid.reason,
      telemetryPath,
      hint: 'Use the telemetry file record stop wrote for this recording, unedited.',
    },
  );
}
