import { randomUUID } from 'node:crypto';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  DURABLE_RESOURCE_REASONS,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import { encodeScreenRecordingCompletionMetadata } from '@agent-device/capture-kit/screen-recording-session-resource';
import { createTransportRecordingSnapshot } from '@agent-device/capture-kit/screen-recording-transport';
import { readReplayableStoredCompletion } from '@agent-device/capture-kit/screen-recording-stop-recovery';
import type {
  DurableCaptureProgress,
  CleanupOutcome,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  type RuntimeOwnerRef,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import {
  type RecordingMarker,
  type ScreenRecordingLiveSnapshot,
  type ScreenRecordingRuntimeOperations,
  type ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import {
  createScreenRecordingCompletion,
  createScreenRecordingLiveHandle,
  assertScreenRecordingOptionsSupported,
} from '@agent-device/capture-kit';
import {
  harmonyRecordingDescriptorCodec,
  cleanupRecoveredHarmonyRecording,
  createHarmonyRecordingEnvelope,
  type HarmonyRecordingDescriptor,
} from './recovery.ts';

import { createHarmonyScreenRecorder, type HarmonyScreenRecorder } from './recorder.ts';
import type { HarmonyToolbox } from '../toolbox.ts';

const HARMONY_SCREEN_RECORDING_BACKEND = 'HarmonyOS ScreenRecorder';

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
  signal: AbortSignal;
}): ScreenRecordingRuntimeOperations {
  const { host, device, owner, signal } = params;
  return Object.freeze({
    screenRecordingStart: async (input) =>
      await startHarmonyRecording({ host, device, owner, input, signal }),
    screenRecordingReattach: async ({ envelope }) => {
      const decoded = harmonyRecordingDescriptorCodec.decode(envelope.descriptor.body);
      const checkpoint = envelope.metadata;
      if (
        decoded.status === 'decoded' &&
        envelope.descriptor.version === 1 &&
        envelope.device.id === device.id &&
        envelope.device.family === 'harmonyos' &&
        checkpoint?.harmonyStoppedFile === decoded.descriptor.fileName &&
        typeof checkpoint.outPath === 'string' &&
        typeof checkpoint.startedAt === 'number' &&
        (checkpoint.scope === 'device' || checkpoint.scope === 'system') &&
        typeof checkpoint.recordOnlySession === 'boolean'
      ) {
        const markers = readCheckpointMarkers(checkpoint.markers);
        const handle = harmonyRecordingHandle(
          host,
          device,
          decoded.descriptor,
          {
            backend: HARMONY_SCREEN_RECORDING_BACKEND,
            outPath: checkpoint.outPath,
            startedAt: checkpoint.startedAt,
            scope: checkpoint.scope,
            recordOnlySession: checkpoint.recordOnlySession,
            showTouches: false,
            gestureEvents: [],
            ...(markers ? { markers } : {}),
            ...(typeof checkpoint.appBundleId === 'string'
              ? {
                  activeSessionApp: {
                    bundleId: checkpoint.appBundleId,
                    ...(typeof checkpoint.appName === 'string' ? { name: checkpoint.appName } : {}),
                  },
                }
              : {}),
            ...(typeof checkpoint.clientOutPath === 'string'
              ? { clientOutPath: checkpoint.clientOutPath }
              : {}),
          },
          true,
        );
        return {
          status: 'active' as const,
          handle: { ...handle, [Symbol.asyncDispose]: async () => {} },
        };
      }
      return {
        status: 'unreattachable' as const,
        reason: DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
        message: 'HarmonyOS recordings cannot be reattached after daemon restart.',
      };
    },
    screenRecordingCleanup: async (input) =>
      cleanupRecoveredHarmonyRecording(input.envelope.descriptor.body),
  } satisfies ScreenRecordingRuntimeOperations);
}

async function startHarmonyRecording(params: {
  host: HarmonyScreenRecordingOperationHost;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  input: ScreenRecordingStartInput;
  signal: AbortSignal;
}) {
  const { host, device, owner, input, signal } = params;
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
  signal.throwIfAborted();
  try {
    // HDC bounds the command. Once dispatched, observe its acknowledgement before deciding
    // whether cancellation owns a recorder to toggle off.
    const start = await host.recorder.start(device, fileName);
    assertHarmonyRecorderCommandSucceeded(start, 'start');
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
  if (signal.aborted) {
    await cleanupLiveHarmonyDescriptor(host, device, descriptor).catch(() => {});
    throw signal.reason;
  }
  const handle = harmonyRecordingHandle(
    host,
    device,
    descriptor,
    createTransportRecordingSnapshot(HARMONY_SCREEN_RECORDING_BACKEND, input),
    false,
  );
  return Object.freeze({
    pendingHandle: new PendingTransferGuard(handle),
    envelope: createHarmonyRecordingEnvelope({ device, owner, input, descriptor }),
  });
}

function harmonyRecordingHandle(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  initial: ScreenRecordingLiveSnapshot,
  recorderStopped: boolean,
) {
  const stopRecorder = async () => {
    if (recorderStopped) return;
    const stop = await host.recorder.stop(device);
    assertHarmonyRecorderCommandSucceeded(stop, 'stop');
    recorderStopped = true;
  };
  let checkpointed = recorderStopped;
  let unjournaledExport: Awaited<ReturnType<typeof exportHarmonyRecording>> | undefined;
  return createScreenRecordingLiveHandle(initial, {
    finish: async (current, progress) => {
      await stopRecorder();
      checkpointed ||= progress !== undefined;
      progress?.record(stoppedRecordingCheckpoint(descriptor, current));
      try {
        const exported = progress
          ? await resumeHarmonyExport(host, device, current, descriptor, progress)
          : (unjournaledExport ??= await exportHarmonyRecording(host, device, current, descriptor));
        return await exported.retireArtifacts(progress);
      } catch (error) {
        if (!progress) throw error;
        const { transportFailed, manualRecoveryRequired, cleanupUnconfirmed } =
          DURABLE_RESOURCE_REASONS;
        const reason = error instanceof AppError ? error.details?.reason : undefined;
        if (
          reason !== transportFailed.reason &&
          reason !== manualRecoveryRequired.reason &&
          reason !== cleanupUnconfirmed.reason
        )
          throw error;
        return {
          status: 'cleanup-pending',
          reason,
          message: error instanceof Error ? error.message : 'HarmonyOS recording could not finish',
        };
      }
    },
    forceCleanup: async () =>
      checkpointed
        ? {
            status: 'cleanup-pending',
            reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
            message:
              'Resume the acknowledged HarmonyOS recording stop to finish its export and cleanup.',
          }
        : await cleanupLiveHarmonyDescriptor(host, device, descriptor, stopRecorder),
  });
}

function stoppedRecordingCheckpoint(
  descriptor: HarmonyRecordingDescriptor,
  current: ScreenRecordingLiveSnapshot,
) {
  return {
    harmonyStoppedFile: descriptor.fileName,
    outPath: current.outPath,
    startedAt: current.startedAt,
    scope: current.scope,
    recordOnlySession: current.recordOnlySession,
    ...(current.markers?.length
      ? { markers: current.markers.map((marker) => ({ tMs: marker.tMs, label: marker.label })) }
      : {}),
    ...(current.activeSessionApp
      ? {
          appBundleId: current.activeSessionApp.bundleId,
          ...(current.activeSessionApp.name ? { appName: current.activeSessionApp.name } : {}),
        }
      : {}),
    ...(current.clientOutPath ? { clientOutPath: current.clientOutPath } : {}),
  };
}

function readCheckpointMarkers(value: unknown): readonly RecordingMarker[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const markers: RecordingMarker[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.tMs === 'number' &&
      Number.isFinite(candidate.tMs) &&
      typeof candidate.label === 'string'
    ) {
      markers.push({ tMs: candidate.tMs, label: candidate.label });
    }
  }
  return markers.length > 0 ? markers : undefined;
}

async function resumeHarmonyExport(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  snapshot: ScreenRecordingLiveSnapshot,
  descriptor: HarmonyRecordingDescriptor,
  progress: DurableCaptureProgress,
) {
  const saved = readReplayableStoredCompletion(progress.learned);
  if (
    saved?.outPath === snapshot.outPath &&
    typeof progress.learned?.harmonyExportSha256 === 'string' &&
    (await host.screenRecording.outputs.sha256(saved.outPath).catch(() => undefined)) ===
      progress.learned.harmonyExportSha256
  ) {
    return harmonyExportDisposal(
      host,
      device,
      descriptor,
      undefined,
      { status: 'completed', result: { ...saved, nativePathDisposition: 'retired' } },
      progress.learned?.harmonyStagingRemoved === true,
    );
  }
  return await exportHarmonyRecording(host, device, snapshot, descriptor, progress);
}

async function prepareHarmonyExport(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  outputPath: string,
  progress?: DurableCaptureProgress,
): Promise<string | undefined> {
  const { recorder } = host;
  const learned = progress?.learned;
  const rebuilding = learned?.completion !== undefined;
  const mediaUri =
    learned?.harmonyMediaRemoved === true
      ? undefined
      : await recorder.findMedia(device, descriptor.fileName);
  if (mediaUri && learned?.harmonyMediaUri !== undefined && mediaUri !== learned.harmonyMediaUri) {
    throw new AppError(
      'COMMAND_FAILED',
      'HarmonyOS recording media no longer matches the stop checkpoint',
      { reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason },
    );
  }
  if (!mediaUri) {
    if (!rebuilding) {
      throw new Error(`failed to find finalized HarmonyOS recording '${descriptor.fileName}'`);
    }
    if (
      learned?.harmonyStagingRemoved === true ||
      (await recorder.stagedFileSize(device, descriptor.remotePath)) === undefined
    ) {
      throw new AppError(
        'COMMAND_FAILED',
        'The HarmonyOS export is unavailable and no device copy could be found. Recover the recording before retrying stop.',
        { reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason },
      );
    }
  }
  if (rebuilding) {
    // A failed pull can leave a file at the export path. The old completion cannot vouch for it.
    progress?.record({
      completion: null,
      ...(mediaUri ? { harmonyMediaUri: mediaUri, harmonyStagingRemoved: false } : {}),
    });
    await host.screenRecording.outputs.prepare(outputPath);
  }
  return mediaUri;
}

async function exportHarmonyRecording(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  snapshot: ScreenRecordingLiveSnapshot,
  descriptor: HarmonyRecordingDescriptor,
  progress?: DurableCaptureProgress,
) {
  const { recorder } = host;
  const mediaUri = await prepareHarmonyExport(host, device, descriptor, snapshot.outPath, progress);
  try {
    if (mediaUri && !(await stageHarmonyMedia(host, device, descriptor, mediaUri))) {
      throw new Error(
        `failed to finalize HarmonyOS recording: ${descriptor.fileName} did not produce a non-empty media file`,
      );
    }
    const pulled = await recorder.pull(device, {
      remotePath: descriptor.remotePath,
      outputPath: snapshot.outPath,
    });
    if (pulled.exitCode !== 0) throw new Error('failed to retrieve HarmonyOS recording');
    const finalization = await host.screenRecording.finalize.complete({
      outputPath: snapshot.outPath,
      showTouches: false,
      gestureEvents: snapshot.gestureEvents,
      ...(snapshot.markers?.length ? { markers: snapshot.markers } : {}),
      targetLabel: 'HarmonyOS recording',
    });
    if (progress) {
      progress.record({
        harmonyExportSha256: await host.screenRecording.outputs.sha256(snapshot.outPath),
      });
    }
    const completion = createScreenRecordingCompletion(snapshot, finalization, {
      stopObservation: { recorder: 'confirmed' },
      nativePathDisposition: 'retired',
      showTouches: false,
    });
    return harmonyExportDisposal(host, device, descriptor, mediaUri, completion);
  } catch (error) {
    if (mediaUri) await recorder.remove(device, descriptor.remotePath).catch(() => {});
    throw error;
  }
}

function harmonyExportDisposal(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  mediaUri: string | undefined,
  completion: ReturnType<typeof createScreenRecordingCompletion>,
  stagingAlreadyRemoved = false,
) {
  let stagingRemoved = stagingAlreadyRemoved;
  let mediaRemoved = false;
  let firstRemoval = true;
  return {
    retireArtifacts: async (progress?: DurableCaptureProgress) => {
      progress?.record({
        ...(mediaUri ? { harmonyMediaUri: mediaUri } : {}),
        ...encodeScreenRecordingCompletionMetadata({
          ...completion.result,
          nativePathDisposition: 'retirable',
        }),
      });
      mediaRemoved ||= progress?.learned?.harmonyMediaRemoved === true;
      const failures: string[] = [];
      const { transportFailed, cleanupUnconfirmed } = DURABLE_RESOURCE_REASONS;
      let reason: typeof transportFailed.reason | typeof cleanupUnconfirmed.reason =
        cleanupUnconfirmed.reason;
      const remove = async (label: string, operation: () => Promise<boolean>) => {
        try {
          if (await operation()) return true;
        } catch (error) {
          if (error instanceof AppError && error.details?.reason === transportFailed.reason) {
            reason = transportFailed.reason;
          }
        }
        failures.push(label);
        return false;
      };
      stagingRemoved ||= await remove('staging artifact', () =>
        host.recorder.remove(device, descriptor.remotePath),
      );
      if (stagingRemoved) progress?.record({ harmonyStagingRemoved: true });
      mediaRemoved ||= await remove('media-library artifact', async () => {
        const uri =
          firstRemoval && mediaUri
            ? mediaUri
            : await host.recorder.findMedia(device, descriptor.fileName);
        const expected = mediaUri ?? progress?.learned?.harmonyMediaUri;
        if (uri && expected !== undefined && uri !== expected) return false;
        return uri === undefined || (await host.recorder.removeMedia(device, uri));
      });
      if (mediaRemoved) progress?.record({ harmonyMediaRemoved: true });
      firstRemoval = false;
      if (stagingRemoved && mediaRemoved) return completion;
      const message = `HarmonyOS recording completed, but cleanup was not confirmed for the ${failures.join(' and ')}.`;
      return {
        status: 'cleanup-pending' as const,
        reason,
        message,
      };
    },
  };
}

function isHarmonyCommandTimeout(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === 'COMMAND_FAILED' &&
    typeof error.details?.timeoutMs === 'number'
  );
}

async function stageHarmonyMedia(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  mediaUri: string,
): Promise<boolean> {
  let previousNonzeroSize: number | undefined;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await host.recorder.remove(device, descriptor.remotePath).catch((error) => {
      if (isHarmonyCommandTimeout(error)) throw error;
    });
    let size: number | undefined;
    try {
      const staged = await host.recorder.stageMedia(device, {
        mediaUri,
        remotePath: descriptor.remotePath,
      });
      if (staged) {
        size = await host.recorder.stagedFileSize(device, descriptor.remotePath);
      }
    } catch (error) {
      if (
        isHarmonyCommandTimeout(error) ||
        !(error instanceof AppError) ||
        error.code !== 'COMMAND_FAILED' ||
        isRequestCanceledError(error) ||
        attempt === 39
      )
        throw error;
    }
    if (size !== undefined && size > 0 && size === previousNonzeroSize) return true;
    previousNonzeroSize = size;
    if (attempt < 39) await host.clock.sleep(250);
  }
  return false;
}

async function cleanupLiveHarmonyDescriptor(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: HarmonyRecordingDescriptor,
  stopRecorder: () => Promise<void> = async () => {
    const stop = await host.recorder.stop(device);
    assertHarmonyRecorderCommandSucceeded(stop, 'stop');
  },
): Promise<CleanupOutcome> {
  const failures = [
    await cleanupFailure(stopRecorder),
    await cleanupFailure(async () => {
      if (!(await host.recorder.remove(device, descriptor.remotePath))) {
        throw new Error('HarmonyOS recording staging artifact removal was not confirmed');
      }
    }),
    await cleanupFailure(async () => await removeHarmonyMedia(host, device, descriptor.fileName)),
  ];
  const failure = failures.find((candidate) => candidate !== undefined);
  if (failure !== undefined) {
    return {
      status: 'cleanup-pending',
      reason:
        failure instanceof AppError &&
        failure.details?.reason === DURABLE_RESOURCE_REASONS.transportFailed.reason
          ? DURABLE_RESOURCE_REASONS.transportFailed.reason
          : DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
      message: failure instanceof Error ? failure.message : 'HarmonyOS recording cleanup failed',
    };
  }
  return { status: 'cleaned' };
}

async function removeHarmonyMedia(
  host: HarmonyScreenRecordingOperationHost,
  device: DeviceInfo,
  fileName: string,
): Promise<void> {
  const mediaUri = await host.recorder.findMedia(device, fileName);
  if (mediaUri && !(await host.recorder.removeMedia(device, mediaUri))) {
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
