import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { provesAndroidScreenRecordTermination } from '@agent-device/contracts/screen-recording-runtime-host';
import { AppError, asAppError } from '@agent-device/kernel/errors';
import type { NativePathDisposition } from '@agent-device/contracts/recording-native-path';
import {
  SCREEN_RECORDING_OUTPUT_REASONS,
  type ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';
import type { NativeChunk } from './manifest.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

const GRACEFUL_STOP_TIMEOUT_MS = 10_000;
const STOP_POLL_INTERVAL_MS = 100;
const PLAYABLE_PULL_ATTEMPTS = 3;
const PLAYABLE_PULL_INTERVAL_MS = 1_000;

export class AndroidScreenRecordingStartRollbackUnconfirmed extends Error {
  constructor(cause: unknown) {
    super('Android screenrecord launch rollback could not be confirmed', { cause });
  }
}

/**
 * Refusal raised when the recording's stop was claimed before a chunk launch was dispatched. It is
 * how the launch owner reports that the stop outran it, so the rotation withdraws without starting a
 * recorder. Only `startPendingChunk` raises it: a commit already in flight runs to its real outcome,
 * because cancelling the host command cannot prove what the device's rename did.
 */
export class AndroidScreenRecordingStopClaimed extends Error {
  constructor() {
    super('Android screenrecord rotation refused: the recording stop was already claimed');
  }
}

export function candidateRemotePaths(
  preferredDir: string | undefined,
  now = Date.now(),
): readonly string[] {
  const dirs = preferredDir
    ? [preferredDir, '/sdcard', '/data/local/tmp']
    : ['/sdcard', '/data/local/tmp'];
  return [...new Set(dirs)].map((directory) => `${directory}/agent-device-recording-${now}.mp4`);
}

/** One recorder launch: the native size unless `size` asks for the reduced one. */
export type ChunkLaunch = Readonly<{ remotePath: string; size?: 'reduced' }>;

export async function startChunkAt(
  transport: Transport,
  { remotePath, size }: ChunkLaunch,
  input: ScreenRecordingStartInput,
  signal?: AbortSignal,
): Promise<NativeChunk> {
  let nativeProcess: Awaited<ReturnType<Transport['start']>>['process'] | undefined;
  try {
    nativeProcess = (
      await transport.start({ remotePath, quality: input.exportQuality ?? 'medium', size }, signal)
    ).process;
    if (
      !/^\d+$/.test(nativeProcess.pid) ||
      !/^\d+$/.test(nativeProcess.startTime) ||
      nativeProcess.remotePath !== remotePath
    ) {
      throw new Error('Android screenrecord returned an invalid process identity');
    }
    if (!(await waitForReady(transport, remotePath, nativeProcess, signal))) {
      // The recorder was alive when the host launched it and is gone, or wrote nothing, by now. Its
      // own startup capture decides: a message there is the device's verdict on the recording, so it
      // replaces this wrap; an empty capture says nothing and this message stands.
      throw (
        (await transport.readStartupFailure(remotePath, signal)) ??
        new Error('Android screenrecord did not begin producing frames')
      );
    }
    return {
      index: 1,
      remotePath,
      remotePid: nativeProcess.pid,
      remoteStartTime: nativeProcess.startTime,
    };
  } catch (error) {
    if (
      nativeProcess &&
      validProcessIdentity(nativeProcess) &&
      !(await rollbackStartedProcess(transport, nativeProcess))
    ) {
      throw new AndroidScreenRecordingStartRollbackUnconfirmed(error);
    }
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    // A chunk that is recording, or one that failed and was reported, holds nothing more for the
    // capture. The read-back removes it; every other settled path discards it here.
    await transport.discardStartupCapture(remotePath, signal);
  }
}

function validProcessIdentity(
  nativeProcess: Awaited<ReturnType<Transport['start']>>['process'],
): boolean {
  return (
    /^\d+$/.test(nativeProcess.pid) &&
    /^\d+$/.test(nativeProcess.startTime) &&
    nativeProcess.remotePath.length > 0
  );
}

/**
 * Resolves whether the active (last) chunk's recorder had already exited, i.e. the video ends before
 * record stop. Earlier chunks always end before stop because rotation replaced them.
 */
export async function stopOwnedChunks(
  transport: Transport,
  chunks: readonly NativeChunk[],
): Promise<boolean> {
  const active = chunks.at(-1);
  let activeAlreadyExited = false;
  let failure: unknown;
  for (const chunk of [...chunks].reverse()) {
    try {
      const alreadyExited = await stopChunk(transport, chunk);
      if (chunk === active) activeAlreadyExited = alreadyExited;
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return activeAlreadyExited;
}

export async function waitForStableArtifacts(
  transport: Transport,
  chunks: readonly NativeChunk[],
): Promise<ReadonlySet<number>> {
  const empty = new Set<number>();
  for (const chunk of chunks) {
    const observed = await observeArtifactSize(transport, chunk);
    if (observed === 'empty') empty.add(chunk.index);
    if (observed === 'unsettled')
      throw new AppError(
        'COMMAND_FAILED',
        `Android recording artifact is not stable: ${chunk.remotePath}`,
        { retriable: true },
      );
  }
  return empty;
}

/**
 * The path of a manifest's only chunk, with no pending recorder, when every size probe finds its
 * file empty or absent. Anything else answers `undefined`: no single chunk is proven to hold no video.
 */
export async function lostOnlyChunk(
  transport: Transport,
  manifest: Readonly<{ chunks: readonly NativeChunk[]; pendingRemotePath?: string }>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const [only, ...rest] = manifest.chunks;
  if (!only || rest.length > 0 || manifest.pendingRemotePath !== undefined) return undefined;
  const lost = await chunkHoldsNoVideo(transport, only, signal);
  signal?.throwIfAborted();
  return lost ? only.remotePath : undefined;
}

/** Whether every size probe of the chunk's file found it empty or absent: it holds no video. */
async function chunkHoldsNoVideo(
  transport: Transport,
  chunk: NativeChunk,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await observeArtifactSize(transport, chunk, signal)) === 'empty';
}

/**
 * Up to three size probes of a chunk's file. `stable` is the same positive size twice in a row;
 * `empty` is every answer empty or absent; anything else, including a probe that could not answer,
 * is `unsettled`.
 */
async function observeArtifactSize(
  transport: Transport,
  chunk: NativeChunk,
  signal?: AbortSignal,
): Promise<'stable' | 'empty' | 'unsettled'> {
  let previousSize: number | undefined;
  let everyAnswerEmpty = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const size = await transport.size(chunk.remotePath, signal);
    if (typeof size === 'number' && size > 0 && size === previousSize) return 'stable';
    previousSize = typeof size === 'number' && size > 0 ? size : undefined;
    if (size !== 0 && size !== undefined) everyAnswerEmpty = false;
    if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  return everyAnswerEmpty ? 'empty' : 'unsettled';
}

/**
 * Pulls each device chunk to its host path under `outputPath`, retrying until the host copy plays.
 * `sniff` is the host's container check (`ftyp` and `moov`), which tells a copy that is no video at
 * all from one a validator merely could not confirm in time.
 */
export async function pullChunks(
  transport: Transport,
  chunks: readonly NativeChunk[],
  outputPath: string,
  sniff: (hostPath: string) => Promise<void>,
  empty: ReadonlySet<number> = new Set(),
): Promise<Readonly<{ count: number; warning: string; rejectedCopy?: string }> | undefined> {
  const lost: { index: number; error: AndroidRecordingArtifactLost }[] = [];
  let count = 0;
  let failure: AppError | undefined;
  let rejectedCopy: string | undefined;
  for (const { index, remotePath } of chunks) {
    // Reserve a slot only for a playable copy, even when a failed pull will require a retry.
    const hostPath = chunkPathAt(outputPath, count + 1);
    try {
      if (empty.has(index)) throw new AndroidRecordingArtifactLost(remotePath);
      await pullPlayableChunk(transport, remotePath, hostPath, sniff);
      count += 1;
      rejectedCopy = undefined;
    } catch (error) {
      if (error instanceof AndroidRecordingArtifactLost) {
        lost.push({ index, error });
        rejectedCopy = error.hostPath ?? rejectedCopy;
      } else {
        const cause = asAppError(error, 'COMMAND_FAILED');
        failure ??= new AppError(
          cause.code,
          `Android recording ${remotePath}: ${cause.message}`,
          { ...cause.details, remotePath },
          cause,
        );
      }
    }
  }
  if (failure) throw failure;
  const [firstLoss] = lost;
  if (!firstLoss) return undefined;
  if (chunks.length === 1) throw firstLoss.error;
  const missing = lost.map(({ index, error }) => `chunk ${index} (${error.remotePath})`);
  const warning = `No playable video in Android recording ${missing.join(', ')}.`;
  if (count === 0)
    throw new AppError('COMMAND_FAILED', warning, {
      reason: SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason,
      retriable: true,
    });
  return { count, warning, rejectedCopy };
}

/**
 * The device answered that a chunk's file holds no video: every size probe found it empty or absent,
 * or every pull succeeded and no copy had a video container. A recorder a reboot killed leaves exactly
 * this, before its data reached storage or before it wrote its index. A probe or pull that could not
 * run, and a copy a validator could not confirm in time, are not this loss. `hostPath` is the copy
 * the pulls wrote, the only host file this collection owns.
 */
export class AndroidRecordingArtifactLost extends AppError {
  readonly remotePath: string;
  readonly hostPath: string | undefined;

  constructor(remotePath: string, hostPath?: string) {
    super(
      'COMMAND_FAILED',
      hostPath === undefined
        ? `Android recording artifact holds no video: ${remotePath}`
        : `failed to retrieve playable Android recording: ${remotePath}`,
      { reason: SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason, remotePath, retriable: true },
    );
    this.name = 'AndroidRecordingArtifactLost';
    this.remotePath = remotePath;
    this.hostPath = hostPath;
  }
}

export async function cleanupChunks(
  transport: Transport,
  chunks: readonly NativeChunk[],
): Promise<void> {
  let failure: unknown;
  for (const chunk of chunks) {
    try {
      if (!(await transport.remove(chunk.remotePath)))
        throw new Error(`failed to remove Android recording artifact: ${chunk.remotePath}`);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

/**
 * Whether this recording's own files still sit on the device (ADR 0024 2.3). This is the only place
 * a disposition is decided: the answer is read from the device, so a value a marker froze before a
 * removal cannot survive as the claim after one, and a removal the device reported but did not
 * perform is still seen as owed. `retired` needs a probe that answered "gone" for every chunk, so a
 * probe that could not run leaves the path owed rather than crediting a removal nobody observed.
 */
export async function nativeChunksDisposition(
  transport: Transport,
  chunks: readonly NativeChunk[],
): Promise<NativePathDisposition> {
  for (const chunk of chunks) {
    if ((await transport.exists(chunk.remotePath)) !== false) return 'retirable';
  }
  return 'retired';
}

export async function rollbackChunks(
  transport: Transport,
  chunks: readonly NativeChunk[],
): Promise<void> {
  try {
    await stopOwnedChunks(transport, chunks);
  } finally {
    await cleanupChunks(transport, chunks);
  }
}

async function waitForReady(
  transport: Transport,
  remotePath: string,
  nativeProcess: Awaited<ReturnType<Transport['start']>>['process'],
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    signal?.throwIfAborted();
    const size = await transport.size(remotePath, signal);
    if (typeof size === 'number' && size > 0) return true;
    if ((await transport.inspect(nativeProcess, signal)) !== 'owned-alive') return false;
    if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  return true;
}

async function rollbackStartedProcess(
  transport: Transport,
  nativeProcess: Awaited<ReturnType<Transport['start']>>['process'],
): Promise<boolean> {
  try {
    const stopped = await transport.stop(nativeProcess, { force: true });
    return (
      (stopped === 'stopped' || stopped === 'already-missing') &&
      (await transport.remove(nativeProcess.remotePath))
    );
  } catch {
    return false;
  }
}

export async function stopChunk(
  transport: Pick<Transport, 'stop' | 'inspect'>,
  chunk: NativeChunk,
): Promise<boolean> {
  const processIdentity = {
    pid: chunk.remotePid,
    remotePath: chunk.remotePath,
    startTime: chunk.remoteStartTime,
  };
  const graceful = await transport.stop(processIdentity);
  if (graceful === 'already-missing') return true;
  if (graceful === 'ownership-lost')
    throw new Error(
      `Android screenrecord ownership could not be confirmed for pid ${chunk.remotePid}`,
    );
  if (await waitForStopped(transport, processIdentity, graceful === 'stopped')) return false;
  const forced = await transport.stop(processIdentity, { force: true });
  if (forced === 'stopped' || forced === 'already-missing') return false;
  throw new Error(`failed to stop Android screenrecord pid ${chunk.remotePid}`);
}

async function pullPlayableChunk(
  transport: Transport,
  remotePath: string,
  outputPath: string,
  sniff: (hostPath: string) => Promise<void>,
): Promise<void> {
  let everyCopyHadNoContainer = true;
  for (let attempt = 0; attempt < PLAYABLE_PULL_ATTEMPTS; attempt += 1) {
    const pulled = await transport.pullPlayable({ remotePath, outputPath });
    if (pulled.exitCode === 0 && pulled.playable) return;
    if (pulled.exitCode !== 0 || !(await lacksVideoContainer(sniff, outputPath)))
      everyCopyHadNoContainer = false;
    if (attempt + 1 < PLAYABLE_PULL_ATTEMPTS) await delay(PLAYABLE_PULL_INTERVAL_MS);
  }
  if (everyCopyHadNoContainer) throw new AndroidRecordingArtifactLost(remotePath, outputPath);
  throw new AppError('COMMAND_FAILED', 'failed to retrieve playable Android recording', {
    retriable: true,
  });
}

/** Whether the host's container check refused the copy as no video, by its typed reason. */
async function lacksVideoContainer(
  sniff: (hostPath: string) => Promise<void>,
  hostPath: string,
): Promise<boolean> {
  try {
    await sniff(hostPath);
    return false;
  } catch (error) {
    return (
      error instanceof AppError &&
      error.details?.reason === SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason
    );
  }
}

async function waitForStopped(
  transport: Pick<Transport, 'inspect'>,
  processIdentity: Awaited<ReturnType<Transport['start']>>['process'],
  signaled: boolean,
): Promise<boolean> {
  const deadline = performance.now() + GRACEFUL_STOP_TIMEOUT_MS;
  while (true) {
    const state = await transport.inspect(processIdentity);
    if (state === 'missing') return true;
    if (provesAndroidScreenRecordTermination(state)) {
      // A signaled recorder loses its command line just before it is gone, so read once more. No
      // other answer lets the caller signal this pid again.
      if (signaled && state === 'ownership-lost') {
        const remaining = Math.max(0, deadline - performance.now());
        await delay(Math.min(STOP_POLL_INTERVAL_MS, remaining));
        if ((await transport.inspect(processIdentity)) === 'missing') return true;
      }
      throw new Error(
        `Android screenrecord ownership could not be confirmed for pid ${processIdentity.pid}`,
      );
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(STOP_POLL_INTERVAL_MS, remaining));
  }
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
