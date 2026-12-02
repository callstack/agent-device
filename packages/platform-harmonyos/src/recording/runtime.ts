import { randomUUID } from 'node:crypto';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import {
  type CleanupOutcome,
  type FinishOutcome,
  isConfirmedCleanup,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  type ResourceOwnershipFence,
  type RuntimeOwnerRef,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type {
  ScreenRecordingCompletion,
  ScreenRecordingLiveHandle,
  ScreenRecordingLiveSnapshot,
  ScreenRecordingReattachInput,
  ScreenRecordingRuntimeOperations,
  ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import {
  createScreenRecordingCompletion,
  createScreenRecordingLiveHandle,
  assertScreenRecordingOptionsSupported,
} from '@agent-device/capture-kit';
import { createTransportRecordingSnapshot } from '@agent-device/capture-kit/screen-recording-transport';
import {
  cleanupRecoveredHarmonyRecording,
  createHarmonyRecordingEnvelope,
  type HarmonyRecordingDescriptor,
} from './recovery.ts';
import {
  createHarmonyScreenRecorder,
  type HarmonyArtifactPresence,
  type HarmonyScreenRecorder,
} from './recorder.ts';
import type { HarmonyToolbox } from '../toolbox.ts';

const HARMONY_SCREEN_RECORDING_BACKEND = 'HarmonyOS ScreenRecorder';

/**
 * The recordings this process started whose device cleanup is still owed, by record fence. A record
 * that names one is this process's own recording, so a later stop or cleanup finishes it through
 * that handle even after its session closed. After a daemon restart none is held, and the recorder's
 * ownership cannot be proven.
 */
export type HarmonyLiveRecordings = Map<
  string,
  Readonly<{ handle: ScreenRecordingLiveHandle; descriptor: HarmonyRecordingDescriptor }>
>;

export function createHarmonyLiveRecordings(): HarmonyLiveRecordings {
  return new Map();
}

function fenceKey(fence: ResourceOwnershipFence): string {
  return `${fence.token}:${fence.generation}`;
}

/** The handle this process holds for exactly the recording the record names, or none. */
function heldRecording(
  liveRecordings: HarmonyLiveRecordings,
  device: DeviceInfo,
  envelope: ScreenRecordingReattachInput['envelope'],
): ScreenRecordingLiveHandle | undefined {
  const held = liveRecordings.get(fenceKey(envelope.fence));
  const body = envelope.descriptor.body;
  return held &&
    envelope.device.id === device.id &&
    body.backend === held.descriptor.backend &&
    body.fileName === held.descriptor.fileName &&
    body.remotePath === held.descriptor.remotePath
    ? held.handle
    : undefined;
}

/**
 * The host the HarmonyOS recording operations consume: output preparation and video finalization
 * from the shared runtime host, plus the HDC recorder this family drives. The recorder is part of
 * the seam rather than a shared host facet, because no other family uses it.
 */
export type HarmonyScreenRecordingOperationHost = Readonly<{
  screenRecording: Pick<PlatformRuntimeHost['screenRecording'], 'finalize' | 'outputs'>;
  clock: PlatformRuntimeHost['clock'];
  recorder: HarmonyScreenRecorder;
}>;

/** Binds the shared runtime host's recording authorities to the HDC recorder this family drives. */
export function createHarmonyRecordingHost(
  host: PlatformRuntimeHost,
  toolbox: HarmonyToolbox,
): HarmonyScreenRecordingOperationHost {
  return Object.freeze({
    screenRecording: host.screenRecording,
    clock: host.clock,
    recorder: createHarmonyScreenRecorder(toolbox.hdc),
  });
}

export function harmonyScreenRecordingFacts(device: DeviceInfo) {
  return device.kind === 'device'
    ? Object.freeze({ available: true } as const)
    : Object.freeze({
        available: false,
        reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
        hint: 'HarmonyOS recording is supported on physical devices only.',
      } as const);
}

export function createHarmonyScreenRecordingOperations(params: {
  host: HarmonyScreenRecordingOperationHost;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  liveRecordings: HarmonyLiveRecordings;
  signal: AbortSignal;
}): ScreenRecordingRuntimeOperations {
  const { host, device, owner, liveRecordings, signal } = params;
  const { recorder } = host;
  return Object.freeze({
    screenRecordingStart: async (input) =>
      await startHarmonyRecording({ host, recorder, device, owner, liveRecordings, input, signal }),
    screenRecordingReattach: async ({ envelope }) => {
      const handle = heldRecording(liveRecordings, device, envelope);
      return handle
        ? { status: 'active' as const, handle }
        : {
            status: 'unreattachable' as const,
            reason: DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
            message: 'HarmonyOS recordings cannot be reattached after daemon restart.',
          };
    },
    screenRecordingCleanup: async ({ envelope }) => {
      const handle = heldRecording(liveRecordings, device, envelope);
      return handle
        ? await handle.forceCleanup()
        : cleanupRecoveredHarmonyRecording(envelope.descriptor.body);
    },
  } satisfies ScreenRecordingRuntimeOperations);
}

async function startHarmonyRecording(params: {
  host: HarmonyScreenRecordingOperationHost;
  recorder: HarmonyScreenRecorder;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  liveRecordings: HarmonyLiveRecordings;
  input: ScreenRecordingStartInput;
  signal: AbortSignal;
}) {
  const { host, recorder, device, owner, liveRecordings, input, signal } = params;
  if (input.scope === 'app') {
    throw new AppError(
      'INVALID_ARGS',
      'HarmonyOS recording captures the whole physical-device screen; use --scope device or --scope system',
    );
  }
  assertScreenRecordingOptionsSupported(
    input,
    { scopes: ['device', 'system'], fps: false, exportQuality: false, hideTouches: false },
    (unsupported) => `HarmonyOS recordings do not support ${unsupported.join(', ')}`,
  );
  signal.throwIfAborted();
  await host.screenRecording.outputs.prepare(input.outputPath);
  const fileName = `agent-device-recording-${randomUUID()}.mp4`;
  const remotePath = `/data/local/tmp/${fileName}`;
  const descriptor = {
    backend: 'harmony-screen-recorder' as const,
    fileName,
    remotePath,
  };
  let start;
  try {
    start = await recorder.start(device, fileName, signal);
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) {
      await cleanupLiveHarmonyDescriptor(recorder, device, descriptor).catch(() => {});
      throw signal.reason;
    }
    throw error;
  }
  assertHarmonyRecorderCommandSucceeded(start, 'start');
  try {
    signal.throwIfAborted();
  } catch (error) {
    await cleanupLiveHarmonyDescriptor(recorder, device, descriptor).catch(() => {});
    throw error;
  }
  const initial = createTransportRecordingSnapshot(HARMONY_SCREEN_RECORDING_BACKEND, input);
  let recorderStopped = false;
  const stopRecorder = async () => {
    if (recorderStopped) return;
    const stop = await recorder.stop(device);
    assertHarmonyRecorderCommandSucceeded(stop, 'stop');
    recorderStopped = true;
  };
  // The export is made once; a finish whose removals were not confirmed retries only those.
  let exported: Promise<HarmonyRecordingExport> | undefined;
  const handle = createScreenRecordingLiveHandle(initial, {
    finish: async (current) => {
      exported ??= exportHarmonyRecording(
        host,
        recorder,
        device,
        current,
        descriptor,
        stopRecorder,
      ).catch((error: unknown) => {
        exported = undefined;
        throw error;
      });
      const outcome = await completeHarmonyRecording(host, await exported);
      if (outcome.status !== 'cleanup-pending') liveRecordings.delete(key);
      return outcome;
    },
    forceCleanup: async () => {
      const outcome = await cleanupLiveHarmonyDescriptor(
        recorder,
        device,
        descriptor,
        stopRecorder,
      );
      if (isConfirmedCleanup(outcome)) liveRecordings.delete(key);
      return outcome;
    },
  });
  const envelope = createHarmonyRecordingEnvelope({ device, owner, input, descriptor });
  const key = fenceKey(envelope.fence);
  liveRecordings.set(key, { handle, descriptor });
  return Object.freeze({ pendingHandle: new PendingTransferGuard(handle), envelope });
}

type HarmonyRecordingExport = Readonly<{
  result: ScreenRecordingCompletion;
  /**
   * The device artifacts still owed a removal, by name. Each leaves once the device itself reports it
   * absent; a removal command's exit status proves nothing.
   */
  removals: Map<string, HarmonyArtifactRemoval>;
}>;

async function exportHarmonyRecording(
  host: HarmonyScreenRecordingOperationHost,
  recorder: HarmonyScreenRecorder,
  device: DeviceInfo,
  snapshot: ScreenRecordingLiveSnapshot,
  descriptor: HarmonyRecordingDescriptor,
  stopRecorder: () => Promise<void>,
): Promise<HarmonyRecordingExport> {
  await stopRecorder();
  const mediaUri = await recorder.findMedia(device, descriptor.fileName);
  if (!mediaUri)
    throw new Error(`failed to find finalized HarmonyOS recording '${descriptor.fileName}'`);
  const staged = await stageHarmonyMedia(host, recorder, device, descriptor, mediaUri);
  if (!staged) {
    throw new Error(
      `failed to finalize HarmonyOS recording: ${descriptor.fileName} did not produce a non-empty media file`,
    );
  }
  try {
    const pulled = await recorder.pull(device, {
      remotePath: descriptor.remotePath,
      outputPath: snapshot.outPath,
    });
    if (pulled.exitCode !== 0) throw new Error('failed to retrieve HarmonyOS recording');
    const finalization = await host.screenRecording.finalize.complete({
      outputPath: snapshot.outPath,
      showTouches: false,
      gestureEvents: snapshot.gestureEvents,
      targetLabel: 'HarmonyOS recording',
    });
    return {
      result: createScreenRecordingCompletion(snapshot, finalization, {
        // One `aa start` toggle was acknowledged for this session's own recorder, and `mediatool`
        // reported the finalized item it left behind.
        stopObservation: { recorder: 'confirmed' },
        nativePathDisposition: 'retirable',
        showTouches: false,
      }),
      removals: new Map([
        [
          'staging artifact',
          {
            remove: () => recorder.remove(device, descriptor.remotePath),
            presence: () => recorder.stagedPresence(device, descriptor.remotePath),
          },
        ],
        [
          'media-library artifact',
          {
            remove: () => recorder.removeMedia(device, mediaUri),
            presence: () => recorder.mediaPresence(device, descriptor.fileName),
          },
        ],
      ]),
    };
  } catch (error) {
    await recorder.remove(device, descriptor.remotePath).catch(() => {});
    throw error;
  }
}

/**
 * Completes an exported recording only once the device confirmed every artifact's removal. The device
 * media is removed only while the export on the host is still readable, so a lost export never
 * takes the only remaining copy with it.
 */
async function completeHarmonyRecording(
  host: HarmonyScreenRecordingOperationHost,
  { result, removals }: HarmonyRecordingExport,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  try {
    await host.screenRecording.finalize.sniff({ outputPath: result.outPath });
  } catch {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
      message: `The HarmonyOS export at ${result.outPath} is no longer readable, so the recording on the device is kept.`,
    };
  }
  for (const [artifact, removal] of removals) {
    if (await removedAndAbsent(removal)) removals.delete(artifact);
  }
  if (removals.size > 0) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
      message: `The HarmonyOS recording was exported, but removal of the ${[
        ...removals.keys(),
      ].join(' and ')} was not confirmed.`,
    };
  }
  return {
    status: 'completed',
    result: { ...result, nativePathDisposition: 'retired' },
    cleanup: { status: 'cleaned' },
  };
}

type HarmonyArtifactRemoval = Readonly<{
  remove(): Promise<boolean>;
  presence(): Promise<HarmonyArtifactPresence>;
}>;

/** Removes an artifact and answers whether the device then reported it absent. */
async function removedAndAbsent(removal: HarmonyArtifactRemoval): Promise<boolean> {
  try {
    await removal.remove();
    return (await removal.presence()) === 'absent';
  } catch {
    return false;
  }
}

async function stageHarmonyMedia(
  host: HarmonyScreenRecordingOperationHost,
  recorder: HarmonyScreenRecorder,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  mediaUri: string,
): Promise<boolean> {
  let previousNonzeroSize: number | undefined;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await recorder.remove(device, descriptor.remotePath).catch(() => {});
    const staged = await recorder.stageMedia(device, {
      mediaUri,
      remotePath: descriptor.remotePath,
    });
    if (staged) {
      const size = await recorder.stagedFileSize(device, descriptor.remotePath);
      if (size !== undefined && size > 0 && size === previousNonzeroSize) return true;
      previousNonzeroSize = size !== undefined && size > 0 ? size : undefined;
    } else {
      previousNonzeroSize = undefined;
    }
    if (attempt < 39) await host.clock.sleep(250);
  }
  return false;
}

async function cleanupLiveHarmonyDescriptor(
  recorder: HarmonyScreenRecorder,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  stopRecorder?: () => Promise<void>,
): Promise<CleanupOutcome> {
  const failures = [
    await cleanupFailure(
      stopRecorder ??
        (async () => {
          assertHarmonyRecorderCommandSucceeded(await recorder.stop(device), 'stop');
        }),
    ),
    await cleanupFailure(async () => {
      await recorder.remove(device, descriptor.remotePath);
      if ((await recorder.stagedPresence(device, descriptor.remotePath)) !== 'absent') {
        throw new Error('HarmonyOS recording staging artifact removal was not confirmed');
      }
    }),
    await cleanupFailure(
      async () => await removeHarmonyMedia(recorder, device, descriptor.fileName),
    ),
  ];
  const failure = failures.find((candidate) => candidate !== undefined);
  if (failure !== undefined) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
      message: failure instanceof Error ? failure.message : 'HarmonyOS recording cleanup failed',
    };
  }
  return { status: 'cleaned' };
}

async function removeHarmonyMedia(
  recorder: HarmonyScreenRecorder,
  device: DeviceInfo,
  fileName: string,
): Promise<void> {
  const mediaUri = await recorder.findMedia(device, fileName);
  if (mediaUri) await recorder.removeMedia(device, mediaUri);
  // Only the media library's own answer that no item is left proves the removal.
  if ((await recorder.mediaPresence(device, fileName)) !== 'absent') {
    throw new Error('HarmonyOS recording media removal was not confirmed');
  }
}

async function cleanupFailure(action: () => Promise<void>): Promise<unknown | undefined> {
  try {
    await action();
    return undefined;
  } catch (error) {
    return error;
  }
}

function assertHarmonyRecorderCommandSucceeded(
  result: Readonly<{ exitCode: number | null; stdout: string; stderr: string }>,
  action: 'start' | 'stop',
): void {
  if (result.exitCode === 0 && result.stdout.includes('start ability successfully')) return;
  const output = result.stdout.trim() || result.stderr.trim() || `hdc exit ${result.exitCode}`;
  throw new Error(`failed to ${action} HarmonyOS screen recording: ${output}`);
}
