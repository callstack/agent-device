import path from 'node:path';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { provesAndroidScreenRecordTermination } from '@agent-device/contracts/screen-recording-runtime-host';
import { AppError } from '@agent-device/kernel/errors';
import type { NativePathDisposition } from '@agent-device/contracts/recording-native-path';
import {
  SCREEN_RECORDING_OUTPUT_REASONS,
  type ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';
import type { NativeChunk } from './manifest.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

const GRACEFUL_STOP_TIMEOUT_MS = 10_000;
const STOP_POLL_INTERVAL_MS = 1_000;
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
): Promise<void> {
  for (const chunk of chunks) {
    const observed = await observeArtifactSize(transport, chunk);
    if (observed === 'empty') throw new AndroidRecordingArtifactLost(chunk.remotePath);
    if (observed === 'unsettled')
      throw new Error(`Android recording artifact is not stable: ${chunk.remotePath}`);
  }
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
): Promise<void> {
  const unplayableChunks: { index: number; remotePath: string }[] = [];
  const playableChunks: { index: number; fileName: string }[] = [];
  for (const { index, remotePath } of chunks) {
    const hostPath = chunkPathAt(outputPath, index);
    try {
      await pullPlayableChunk(transport, remotePath, hostPath, sniff);
      playableChunks.push({ index, fileName: path.basename(hostPath) });
    } catch (error) {
      // A single lost chunk still needs the reboot proof. Only a confirmed loss is local to a chunk.
      if (chunks.length === 1 || !(error instanceof AndroidRecordingArtifactLost)) throw error;
      unplayableChunks.push({ index, remotePath });
    }
  }
  if (unplayableChunks.length === 0) return;

  // The collected set is incomplete. Leave it unjournaled so a retry pulls every chunk again.
  const missing = unplayableChunks.map(({ index, remotePath }) => `chunk ${index} (${remotePath})`);
  const copies = playableChunks.map(({ index, fileName }) => `chunk ${index} (${fileName})`);
  throw new AppError(
    'COMMAND_FAILED',
    `No playable video in Android recording ${missing.join(', ')}.`,
    {
      reason: SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason,
      retriable: true,
      unplayableChunks,
      playableChunks,
      hint: copies.length
        ? `Before retrying record stop, copy these playable files from the recording host's output directory: ${copies.join(', ')}.`
        : 'No chunk was playable. The device files are still available for another record stop.',
    },
  );
}

/**
 * The device answered that a chunk's file holds no video: every size probe found it empty or absent,
 * or every pull succeeded and no copy had a video container. A recorder a reboot killed leaves exactly
 * this, before its data reached storage or before it wrote its index. A probe or pull that could not
 * run, and a copy a validator could not confirm in time, are not this loss. `hostPath` is the copy
 * the pulls wrote, the only host file this collection owns.
 */
export class AndroidRecordingArtifactLost extends Error {
  readonly remotePath: string;
  readonly hostPath: string | undefined;

  constructor(remotePath: string, hostPath?: string) {
    super(
      hostPath === undefined
        ? `Android recording artifact holds no video: ${remotePath}`
        : 'failed to retrieve playable Android recording',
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
  transport: Transport,
  chunk: NativeChunk | undefined,
): Promise<boolean> {
  if (!chunk) return false;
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
  if (await waitForStopped(transport, processIdentity)) return false;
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
  throw new Error('failed to retrieve playable Android recording');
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
  transport: Transport,
  processIdentity: Awaited<ReturnType<Transport['start']>>['process'],
): Promise<boolean> {
  for (let elapsed = 0; elapsed <= GRACEFUL_STOP_TIMEOUT_MS; elapsed += STOP_POLL_INTERVAL_MS) {
    const state = await transport.inspect(processIdentity);
    if (state === 'missing') return true;
    if (provesAndroidScreenRecordTermination(state)) {
      throw new Error(
        `Android screenrecord ownership could not be confirmed for pid ${processIdentity.pid}`,
      );
    }
    if (elapsed < GRACEFUL_STOP_TIMEOUT_MS) await delay(STOP_POLL_INTERVAL_MS);
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
