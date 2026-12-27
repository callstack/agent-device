import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { ANDROID_SCREEN_RECORDING_REASONS } from '@agent-device/contracts/screen-recording-runtime-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { ScreenRecordingStartInput } from '@agent-device/contracts/screen-recording-runtime';
import {
  AndroidScreenRecordingStartRollbackUnconfirmed,
  AndroidScreenRecordingStopClaimed,
  candidateRemotePaths,
  rollbackChunks,
  startChunkAt,
  type ChunkLaunch,
} from './chunks.ts';
import { createNativeManifest, type NativeChunk } from './manifest.ts';
import { persistNativeManifest, removeNativeManifest } from './manifest-store.ts';
import { reconcileStartEvidence } from './start-reconciliation.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

/**
 * Whether a launch may still dispatch the chunk's one reduced-size recorder after an encoder
 * refusal. A launch beside a live recorder may not: its refusal can mean only that the device has no
 * second encoder.
 */
export type ReducedSizeRetry = { state: 'available' | 'unavailable' };

export async function startInitialTransaction(params: {
  transport: Transport;
  device: DeviceInfo;
  input: ScreenRecordingStartInput;
  startedAt: number;
  signal: AbortSignal;
  prepareOutput: () => Promise<void>;
}): Promise<Readonly<{ chunk: NativeChunk; manifestPath: string; startedAtMs: number }>> {
  const { transport, device, input, startedAt, signal, prepareOutput } = params;
  await reconcileStartEvidence(transport, device);
  await prepareOutput();
  let last: unknown;
  let startupRefusal: unknown;
  const reducedRetry: ReducedSizeRetry = { state: 'available' };
  let launches = nativeLaunches(undefined);
  while (launches.length > 0) {
    const [launch, ...remaining] = launches as [ChunkLaunch, ...ChunkLaunch[]];
    const { remotePath } = launch;
    const manifestPath = transport.manifestPathFor(remotePath);
    await persistNativeManifest(
      transport,
      manifestPath,
      createNativeManifest(device, input, startedAt, [], remotePath, transport.mode),
      signal,
    );
    let chunk: NativeChunk;
    let startedAtMs: number;
    try {
      // Timestamp immediately before launching, the way the stop signal is timestamped, so the
      // window a short clip is measured against holds only the recording.
      startedAtMs = Date.now();
      chunk = await startChunkAt(transport, launch, input, signal);
    } catch (error) {
      if (signal.aborted) {
        await retireCanceledLaunchMarker(transport, manifestPath, error);
        throw signal.reason;
      }
      await removeFailedCandidateManifest(transport, manifestPath, error);
      // A refusal may be about this candidate's directory, so the loop still tries the next one. But
      // the recorder's own verdict outranks the last candidate's wrap when none of them records.
      if (isRecorderStartupRefusal(error)) startupRefusal ??= error;
      last = error;
      launches = launchesAfter(error, launch, remaining, reducedRetry);
      continue;
    }
    try {
      await persistNativeManifest(
        transport,
        manifestPath,
        createNativeManifest(device, input, startedAt, [chunk], undefined, transport.mode),
        signal,
      );
    } catch (error) {
      await rollbackPublishedChunk(transport, manifestPath, chunk);
      throw error;
    }
    return { chunk, manifestPath, startedAtMs };
  }
  throw startupRefusal ?? last ?? new Error('Android screenrecord did not begin producing frames');
}

function nativeLaunches(preferredDir: string | undefined): readonly ChunkLaunch[] {
  return candidateRemotePaths(preferredDir).map((remotePath) => ({ remotePath }));
}

/**
 * What a chunk may still launch after a failure. Another directory cannot change what the encoder
 * refused, so that refusal leads only to the reduced size; any other failure leads to the next one.
 */
function launchesAfter(
  error: unknown,
  { remotePath }: ChunkLaunch,
  remaining: readonly ChunkLaunch[],
  reducedRetry: ReducedSizeRetry,
): readonly ChunkLaunch[] {
  if (!(error instanceof AppError) || error.details?.encoderRefused !== true) return remaining;
  if (reducedRetry.state === 'unavailable') return [];
  reducedRetry.state = 'unavailable';
  return [{ remotePath, size: 'reduced' }, ...remaining];
}

async function retireCanceledLaunchMarker(
  transport: Transport,
  manifestPath: string,
  launchError: unknown,
): Promise<void> {
  // `startChunkAt` has already rolled back the child and its artifact. Retire the pre-launch
  // marker only when that cleanup is confirmed; otherwise leave it for fenced recovery.
  if (launchError instanceof AndroidScreenRecordingStartRollbackUnconfirmed) return;
  await removeNativeManifest(transport, manifestPath).catch(() => {});
}

async function rollbackPublishedChunk(
  transport: Transport,
  manifestPath: string,
  chunk: NativeChunk,
): Promise<void> {
  try {
    await rollbackChunks(transport, [chunk]);
  } catch {
    // Retain the pending marker when native cleanup is uncertain so a fenced recovery can prove
    // ownership before a later start is admitted.
    return;
  }
  await removeNativeManifest(transport, manifestPath).catch(() => {});
}

export async function startPendingChunk(params: {
  transport: Transport;
  device: DeviceInfo;
  input: ScreenRecordingStartInput;
  startedAt: number;
  chunks: readonly NativeChunk[];
  manifestPath: string;
  preferredDir: string;
  reducedRetry: ReducedSizeRetry;
  // Refuses a device start once the recording's stop has been claimed.
  launchAdmission: AbortSignal;
}): Promise<NativeChunk> {
  const {
    transport,
    device,
    input,
    startedAt,
    chunks,
    manifestPath,
    preferredDir,
    reducedRetry,
    launchAdmission,
  } = params;
  let last: unknown;
  let startupRefusal: unknown;
  let launches = nativeLaunches(preferredDir);
  while (launches.length > 0) {
    const [launch, ...remaining] = launches as [ChunkLaunch, ...ChunkLaunch[]];
    if (launchAdmission.aborted) throw new AndroidScreenRecordingStopClaimed();
    await persistNativeManifest(
      transport,
      manifestPath,
      createNativeManifest(device, input, startedAt, chunks, launch.remotePath, transport.mode),
    );
    try {
      // The pending evidence is on the device, but the stop may have been claimed while it was being
      // written. Refuse here rather than dispatch a recorder the recording has already given up.
      if (launchAdmission.aborted) throw new AndroidScreenRecordingStopClaimed();
      return await startChunkAt(transport, launch, input);
    } catch (error) {
      if (error instanceof AndroidScreenRecordingStartRollbackUnconfirmed) throw error;
      await clearPendingLaunchEvidence({
        transport,
        device,
        input,
        startedAt,
        chunks,
        manifestPath,
        launchError: error,
      });
      if (isRecorderStartupRefusal(error)) startupRefusal ??= error;
      last = error;
      launches = launchesAfter(error, launch, remaining, reducedRetry);
    }
  }
  throw startupRefusal ?? last ?? new Error('failed to start next Android recording chunk');
}

/**
 * Clears the pending marker, which names a recorder nothing launched when the refusal raised this
 * error. A marker the device will not release leaves cleanup to fenced recovery.
 */
async function clearPendingLaunchEvidence(params: {
  transport: Transport;
  device: DeviceInfo;
  input: ScreenRecordingStartInput;
  startedAt: number;
  chunks: readonly NativeChunk[];
  manifestPath: string;
  launchError: unknown;
}): Promise<void> {
  const { transport, device, input, startedAt, chunks, manifestPath, launchError } = params;
  try {
    await persistNativeManifest(
      transport,
      manifestPath,
      createNativeManifest(device, input, startedAt, chunks, undefined, transport.mode),
    );
  } catch {
    throw new AndroidScreenRecordingStartRollbackUnconfirmed(launchError);
  }
}

async function removeFailedCandidateManifest(
  transport: Transport,
  manifestPath: string,
  launchError: unknown,
): Promise<void> {
  if (launchError instanceof AndroidScreenRecordingStartRollbackUnconfirmed) throw launchError;
  try {
    await removeNativeManifest(transport, manifestPath);
  } catch {
    throw new AndroidScreenRecordingStartRollbackUnconfirmed(launchError);
  }
}

/** Whether the launch owner reports the recorder's own refusal, not a lost request or a dead path. */
function isRecorderStartupRefusal(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === ANDROID_SCREEN_RECORDING_REASONS.startupFailed.reason
  );
}
