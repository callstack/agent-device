import {
  isIosFamily,
  resolveApplePlatformName,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError, asAppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import { execFailureDetails } from '@agent-device/host-kit/command';
import {
  type CleanupOutcome,
  type DurableCaptureProgress,
  type FinishOutcome,
  isConfirmedCleanup,
} from '@agent-device/contracts/durable-resource';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';
import {
  type RuntimeOwnerRef,
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type {
  IosUsbCaptureStart,
  ScreenRecordingBackgroundProcess,
} from '@agent-device/contracts/screen-recording-runtime-host';
import {
  SCREEN_RECORDING_OUTPUT_REASONS,
  type ScreenRecordingCompletion,
  type ScreenRecordingLiveHandle,
  type ScreenRecordingLiveSnapshot,
  type ScreenRecordingRuntimeOperations,
  type ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import { createScreenRecordingLiveHandle } from '@agent-device/capture-kit';
import {
  nativeRecordingPath,
  type RecorderStop,
  stopAndExportScreenRecording,
} from '@agent-device/capture-kit/recording-stop-sequence';
import {
  completeAppleRecording as completion,
  finalizeAppleRecordingFromCollected,
} from './completion.ts';
import {
  cleanupAppleRecording,
  createAppleRecordingEnvelope,
  reattachAppleRecording,
  retireRunnerRecordingFile,
  type AppleRunnerExportRestore,
  hostRecorderExportCoordinates,
  type AppleHostRecorderBackend,
  type AppleRecordingDescriptor,
  type AppleScreenRecordingOperationHost,
  type AppleHostRecorderExportRestore,
} from './recovery.ts';
import { validateAppleSimulatorRecording } from './validation.ts';
import { AppleRecorderLifecycle } from './recorder-state.ts';

/**
 * A recorder that runs on the host and writes the device's screen to a file it owns: `simctl
 * recordVideo` for a simulator, or USB screen capture for a physical iOS device on a cable.
 */
type AppleHostRecorderKind = Readonly<{
  label: string;
  purpose: string;
  start(
    host: AppleScreenRecordingOperationHost,
    device: DeviceInfo,
    outputPath: string,
    signal: AbortSignal,
  ): Promise<IosUsbCaptureStart>;
}>;

const HOST_RECORDERS: Readonly<Record<AppleHostRecorderBackend, AppleHostRecorderKind>> = {
  simctl: {
    label: 'simctl recordVideo',
    purpose: 'simctl-screen-recording',
    start: async (host, device, outputPath, signal) => ({
      status: 'recording',
      process: await host.screenRecording.apple.startSimulator(device, outputPath, signal),
    }),
  },
  'usb-capture': {
    label: 'iOS USB screen capture',
    purpose: 'ios-usb-capture-recording',
    start: async (host, device, outputPath, signal) =>
      await host.screenRecording.apple.startUsbCapture(device, outputPath, signal),
  },
};

/** Names the export in finalizer messages for the Apple OS the device runs. */
function hostRecordingTargetLabel(device: DeviceInfo): string {
  return `${resolveApplePlatformName(undefined, device.appleOs)} recording`;
}

export function appleScreenRecordingFacts(device: DeviceInfo) {
  if (
    isIosFamily(device) &&
    device.kind === 'device' &&
    device.iosPhysicalDeviceBackend === 'xctest'
  ) {
    return unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
      'This command requires a CoreDevice-backed physical iOS device. The selected XCTest backend supports open, close, interactions, snapshots, and screenshots.',
    );
  }
  return Object.freeze({ available: true } as const);
}

export function createAppleScreenRecordingOperations(params: {
  host: AppleScreenRecordingOperationHost;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  signal: AbortSignal;
}): ScreenRecordingRuntimeOperations {
  const { host, device, owner, signal } = params;
  return Object.freeze({
    screenRecordingStart: async (input) =>
      await startAppleRecording({ host, device, owner, input, signal }),
    screenRecordingReattach: async (input) => {
      const reattached = await reattachAppleRecording({ host, device, envelope: input.envelope });
      if (reattached.status === 'restore-export') {
        return {
          status: 'active',
          handle: hostRecorderExportHandle({ host, device, restored: reattached }),
        };
      }
      if (reattached.status === 'restore-runner-export') {
        return {
          status: 'active',
          handle: runnerExportHandle({ host, device, restored: reattached }),
        };
      }
      return reattached;
    },
    screenRecordingCleanup: async (input) =>
      await cleanupAppleRecording(
        host,
        device,
        input.envelope.descriptor.body,
        input.envelope.sessionId,
      ),
  } satisfies ScreenRecordingRuntimeOperations);
}

type AppleRecordingStartParams = Readonly<{
  host: AppleScreenRecordingOperationHost;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  input: ScreenRecordingStartInput;
  signal: AbortSignal;
}>;

async function startAppleRecording(params: AppleRecordingStartParams) {
  params.signal.throwIfAborted();
  const lifecycle = new AppleRecorderLifecycle();
  const selected =
    params.device.kind === 'simulator'
      ? 'simctl'
      : await params.host.screenRecording.apple.physicalDeviceRecorder(params.device);
  lifecycle.apply({ type: 'select', recorder: selected });
  if (selected !== 'runner') {
    const started = await startAppleHostRecording(params, selected, lifecycle);
    if (started !== undefined) return started;
  }
  return await startAppleRunnerRecording(params, lifecycle);
}

/**
 * Starts a host recorder. Answers `undefined` after USB capture ended before its first frame for a
 * reason the runner recorder does not share: the lifecycle then holds the fallback to the runner.
 */
async function startAppleHostRecording(
  params: AppleRecordingStartParams,
  backend: AppleHostRecorderBackend,
  lifecycle: AppleRecorderLifecycle,
) {
  const { host, device, owner, input, signal } = params;
  const recorder = HOST_RECORDERS[backend];
  await validateAppleSimulatorRecording(device, input, host.screenRecording.apple.isRunnerBundleId);
  const clockAnchor = input.activeSessionApp
    ? await host.screenRecording.apple.captureClockAnchor(
        device,
        input.activeSessionApp.bundleId,
        signal,
        input.requestId,
      )
    : undefined;
  // The recorder owns its own file and the export is produced from a copy of it (ADR 0024 2.3), so a
  // stop that fails midway cannot leave the caller's path holding bytes the next attempt has to guess
  // about. The recorder is told where to write; the caller's path is written once, from the copy.
  const nativePath = nativeRecordingPath(input.outputPath);
  await host.screenRecording.outputs.prepare(nativePath);
  const started = await recorder.start(host, device, nativePath, signal);
  if (started.status === 'unavailable') {
    lifecycle.apply({ type: 'fall-back', reason: started.reason });
    await host.screenRecording.outputs.remove(nativePath);
    return undefined;
  }
  const nativeProcess = started.process;
  const processes = nativeProcess.markers;
  if (!processes || processes.length === 0) {
    await settleHostRecorderProcess(nativeProcess).catch(() => {});
    throw new Error(`${recorder.label} did not expose durable process identity`);
  }
  try {
    signal.throwIfAborted();
    host.screenRecording.ownedProcesses.replace(
      { kind: 'session', sessionId: input.sessionId },
      processes.map((process) => ({ ...process, purpose: recorder.purpose })),
    );
  } catch (error) {
    try {
      host.screenRecording.ownedProcesses.clear({ kind: 'session', sessionId: input.sessionId });
    } catch {
      // Preserve the spawn/publication error; startup cleanup still has the process handle.
    }
    await settleHostRecorderProcess(nativeProcess).catch(() => {});
    throw error;
  }
  // The exit stays in scope because it is the one thing that explains an unreadable file: naming it
  // turns a permanent condition into a way out instead of a retry loop on the same bytes.
  let recorderExit: string | undefined;
  let exported = false;
  let recorderResult: HostCommandResult | undefined;
  const stopHostRecorder = async (): Promise<RecorderStop> => {
    // An exited recorder is an observation about the recorder, not about the export: it wrote
    // whatever it wrote, and the playability rule is what answers whether that is a video
    // (ADR 0024 2.2). Refusing by exit code alone threw away a finished recording and left a retry
    // that could only re-read the same settled exit, so the exit is disclosed and collection proceeds.
    await nativeProcess.terminate();
    const result = await nativeProcess.wait;
    recorderResult = result;
    recorderExit = describeHostRecorderExit(recorder.label, result);
    host.screenRecording.ownedProcesses.clear({ kind: 'session', sessionId: input.sessionId });
    return {
      observation: { recorder: 'confirmed' },
      ...(recorderExit === undefined
        ? {}
        : {
            warning: `${recorderExit} before record stop; the video covers only what the recorder wrote before it stopped.`,
          }),
    };
  };
  lifecycle.apply({ type: 'first-frame' });
  const startedSnapshot = snapshot(input, recorder.label, {}, clockAnchor);
  return startResult({
    device,
    owner,
    input,
    descriptor: {
      backend,
      outputPath: nativePath,
      processes,
      recording: hostRecorderExportCoordinates(startedSnapshot),
    },
    snapshot: startedSnapshot,
    finish: (current, progress) =>
      stopAndExportScreenRecording({
        snapshot: current,
        progress,
        steps: {
          stop: stopHostRecorder,
          collect: async (collectedPath) => {
            try {
              await collectHostRecording(host, nativePath, collectedPath);
            } catch (collectError) {
              throw recorderExitEndedTheRecording(collectError, recorderExit, recorderResult);
            }
          },
          finalize: async ({ collectedPath, exportPath }) => {
            try {
              return await finalizeAppleRecordingFromCollected({
                host,
                snapshot: current,
                targetLabel: hostRecordingTargetLabel(device),
                collectedPath,
                exportPath,
              });
            } catch (exportError) {
              throw recorderExitEndedTheRecording(exportError, recorderExit, recorderResult);
            }
          },
          discard: async (collectedPath) => {
            await host.screenRecording.outputs.remove(collectedPath);
          },
        },
      }).then(async (result) => {
        exported = true;
        return completeOnceRetired(result, await removeHostRecorderFile(host, nativePath));
      }),
    cleanup: async () => {
      const result = await cleanupHostRecorderProcess(nativeProcess);
      if (!isConfirmedCleanup(result)) return result;
      host.screenRecording.ownedProcesses.clear({ kind: 'session', sessionId: input.sessionId });
      return await retireExportedRecorderFile(host, nativePath, exported, result);
    },
  });
}

/**
 * The stop a host recording gets when its recorder died with its daemon. There is no recorder left
 * to signal and no gesture event left to burn in, and every other step is the one the first stop would
 * have run — including which of them are still owed, which the shared sequence decides from the
 * checkpoints the first attempt journaled.
 */
function hostRecorderExportHandle(
  params: Readonly<{
    host: AppleScreenRecordingOperationHost;
    device: DeviceInfo;
    restored: AppleHostRecorderExportRestore;
  }>,
): ScreenRecordingLiveHandle {
  const {
    host,
    device,
    restored: { backend, recording, nativePath, cleanup },
  } = params;
  const { label } = HOST_RECORDERS[backend];
  let exported = false;
  const snapshot: ScreenRecordingLiveSnapshot = Object.freeze({
    ...recording,
    backend: label,
    gestureEvents: [],
  });
  return createScreenRecordingLiveHandle(snapshot, {
    finish: (current, progress) =>
      stopAndExportScreenRecording({
        snapshot: current,
        progress,
        steps: {
          stop: async () => ({
            observation: { recorder: 'confirmed' as const },
            warning:
              `${label} had already ended when record stop reattached to it; ` +
              'the video covers only what the recorder wrote before it stopped.',
          }),
          collect: async (collectedPath) => {
            await collectHostRecording(host, nativePath, collectedPath);
          },
          finalize: async ({ collectedPath, exportPath }) =>
            await finalizeAppleRecordingFromCollected({
              host,
              snapshot: current,
              targetLabel: hostRecordingTargetLabel(device),
              collectedPath,
              exportPath,
              ...(recording.showTouches
                ? {
                    overlayUnavailable:
                      'the daemon that held the touch events ended before record stop',
                  }
                : {}),
            }),
          discard: async (collectedPath) => {
            await host.screenRecording.outputs.remove(collectedPath);
          },
        },
      }).then(async (result) => {
        exported = true;
        return completeOnceRetired(result, await removeHostRecorderFile(host, nativePath));
      }),
    forceCleanup: async () => {
      const result = await cleanup();
      return isConfirmedCleanup(result)
        ? await retireExportedRecorderFile(host, nativePath, exported, result)
        : result;
    },
  });
}

/**
 * The stop a runner recording gets after its daemon died with video already journaled. The runner's
 * stop was acknowledged before the copy was journaled, so no recorder is signalled again: the export
 * is finished from the journal and the device file retired before the record completes.
 */
function runnerExportHandle(
  params: Readonly<{
    host: AppleScreenRecordingOperationHost;
    device: DeviceInfo;
    restored: AppleRunnerExportRestore;
  }>,
): ScreenRecordingLiveHandle {
  const { host, device, restored } = params;
  const { recording, ...file } = restored;
  const recovered: ScreenRecordingLiveSnapshot = Object.freeze({
    ...recording,
    backend: 'runner AVAssetWriter',
    gestureEvents: [],
  });
  return createScreenRecordingLiveHandle(recovered, {
    finish: async (current, progress) =>
      await exportAndRetireRunnerRecording({
        host,
        device,
        snapshot: current,
        progress,
        file,
        stop: async () => {
          throw new Error('record stop reached the runner stop of a recording it already stopped');
        },
        ...(recording.showTouches
          ? { overlayUnavailable: 'the daemon that held the touch events ended before record stop' }
          : {}),
      }),
    forceCleanup: async () => await retireRunnerRecordingFile(host, device, file),
  });
}

/**
 * Stops a runner recording, copies its device file off, journals the export, and completes only once
 * the runner confirms that exact device file is gone. Every step after the stop is journaled, so a
 * retry repeats only what is still owed.
 */
async function exportAndRetireRunnerRecording(
  params: Readonly<{
    host: AppleScreenRecordingOperationHost;
    device: DeviceInfo;
    snapshot: ScreenRecordingLiveSnapshot;
    progress?: DurableCaptureProgress;
    file: Parameters<typeof retireRunnerRecordingFile>[2];
    stop(): Promise<RecorderStop>;
    overlayUnavailable?: string;
  }>,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  const { host, device, snapshot: current, file } = params;
  const exported = await stopAndExportScreenRecording({
    snapshot: current,
    progress: params.progress,
    steps: {
      stop: params.stop,
      collect: async (collectedPath) => {
        await host.screenRecording.apple.retrieveRunnerRecording(
          device,
          file.remotePath,
          collectedPath,
        );
        await host.screenRecording.finalize.sniff({ outputPath: collectedPath });
      },
      finalize: async ({ collectedPath, exportPath }) =>
        await finalizeAppleRecordingFromCollected({
          host,
          snapshot: current,
          targetLabel: 'iOS recording',
          collectedPath,
          exportPath,
          ...(params.overlayUnavailable === undefined
            ? {}
            : { overlayUnavailable: params.overlayUnavailable }),
        }),
      discard: async (collectedPath) => {
        await host.screenRecording.outputs.remove(collectedPath);
      },
    },
  });
  const retired = await retireRunnerRecordingFile(host, device, file);
  if (retired.status === 'cleanup-pending') {
    return {
      ...retired,
      // The export is written at the daemon-side path; a remote caller's own path gets it only once a
      // stop delivers it.
      message: `${retired.message ?? 'The runner recording file was not removed.'} The export at ${
        current.outPath
      } is kept, ${
        retired.reason === DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason
          ? 'but record stop cannot remove the device copy: use the export, and remove that copy yourself.'
          : retired.reason === DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason
            ? 'and a record stop through the runner authority that wrote it serves it.'
            : 'and the next record stop serves it.'
      }`,
    };
  }
  return completeOnceRetired(exported, retired);
}

/**
 * Completes a stop whose export is journaled once the recorder's own file is confirmed gone. Until
 * then the record stays pending, and the next stop replays the export and repeats only the removal
 * (ADR 0024 2.3).
 */
function completeOnceRetired(
  result: ScreenRecordingCompletion,
  cleanup: CleanupOutcome,
): FinishOutcome<ScreenRecordingCompletion> {
  return isConfirmedCleanup(cleanup)
    ? { status: 'completed', result: { ...result, nativePathDisposition: 'retired' }, cleanup }
    : cleanup;
}

/**
 * Once the export is journaled the recorder's own file is owed a removal before the record may settle.
 * Before that it is the only copy of the video, so a process-only cleanup leaves it in place.
 */
async function retireExportedRecorderFile(
  host: AppleScreenRecordingOperationHost,
  nativePath: string,
  exported: boolean,
  processCleanup: CleanupOutcome,
): Promise<CleanupOutcome> {
  return exported ? await removeHostRecorderFile(host, nativePath) : processCleanup;
}

async function removeHostRecorderFile(
  host: AppleScreenRecordingOperationHost,
  nativePath: string,
): Promise<CleanupOutcome> {
  return (await host.screenRecording.outputs.remove(nativePath)) === 'removed'
    ? { status: 'cleaned' }
    : {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
        message: `The recorder's own file is still on this host: ${nativePath}`,
      };
}

async function collectHostRecording(
  host: AppleScreenRecordingOperationHost,
  nativePath: string,
  collectedPath: string,
): Promise<void> {
  // The copy gets the container sniff before it is checkpointed; the full playability verdict
  // runs once, on the export `finalize` writes from it.
  await host.screenRecording.outputs.copy({ from: nativePath, to: collectedPath });
  await host.screenRecording.finalize.sniff({ outputPath: collectedPath });
}

async function startAppleRunnerRecording(
  params: AppleRecordingStartParams,
  lifecycle: AppleRecorderLifecycle,
) {
  const { host, device, owner, input, signal } = params;
  const appBundleId = input.activeSessionApp?.bundleId;
  if (!appBundleId) {
    throw new TypeError('Apple runner recording requires an active app session identity');
  }
  await host.screenRecording.outputs.prepare(input.outputPath);
  const result = await host.screenRecording.apple.runRunner(
    device,
    {
      kind: 'start',
      appBundleId,
      outputPath: input.outputPath,
      ...(input.fps === undefined ? {} : { fps: input.fps }),
    },
    signal,
  );
  if (!result.runnerSessionId || !result.runnerAuthority) {
    throw new Error('Apple runner recording did not expose durable session ownership');
  }
  const runnerOwnership = {
    runnerSessionId: result.runnerSessionId,
    runnerAuthority: result.runnerAuthority,
  } as const;
  let runnerStop: Promise<void> | undefined;
  // A stop the runner refused has to be asked again by the next `record stop`, exactly as the live
  // handle re-drives a refused finish; only an in-flight or completed stop stays shared.
  const stopRunner = () => {
    runnerStop ??= runAppleRecordingOperation(() =>
      host.screenRecording.apple
        .runRunner(device, { kind: 'stop', appBundleId, ...runnerOwnership })
        .then(() => undefined),
    ).catch((error: unknown) => {
      runnerStop = undefined;
      throw error;
    });
    return runnerStop;
  };
  if (!runnerDescriptorMatchesDevice(device, result.remotePath)) {
    await stopRunner().catch(() => {});
    throw new Error('Apple runner recording did not expose coherent durable media ownership');
  }
  try {
    signal.throwIfAborted();
  } catch (error) {
    await stopRunner().catch(() => {});
    throw error;
  }
  const recording = lifecycle.apply({ type: 'first-frame' });
  const fallbackReason = recording.phase === 'recording' ? recording.fallbackReason : undefined;
  const runnerFile =
    result.runnerContainer === undefined ? {} : { runnerContainer: result.runnerContainer };
  const startedSnapshot = snapshot(
    input,
    'runner AVAssetWriter',
    result,
    undefined,
    fallbackReason,
  );
  return startResult({
    device,
    owner,
    input,
    descriptor: {
      backend: 'runner',
      outputPath: input.outputPath,
      appBundleId,
      ...runnerOwnership,
      ...(result.remotePath === undefined
        ? {}
        : {
            remotePath: result.remotePath,
            ...runnerFile,
            recording: hostRecorderExportCoordinates(startedSnapshot),
          }),
    },
    snapshot: startedSnapshot,
    finish: async (current, progress) => {
      const remotePath = result.remotePath;
      if (remotePath === undefined) {
        // Without a device path the runner wrote the export path itself, so the stop its exact
        // session acknowledged is what releases the recording.
        await stopRunner();
        return {
          status: 'completed',
          result: await completion({
            host,
            snapshot: current,
            targetLabel: device.appleOs === 'macos' ? 'macOS recording' : 'iOS recording',
            stopObservation: { recorder: 'confirmed' },
          }),
          cleanup: { status: 'cleaned' },
        };
      }
      return await exportAndRetireRunnerRecording({
        host,
        device,
        snapshot: current,
        progress,
        file: { remotePath, ...runnerFile, runnerAuthority: runnerOwnership.runnerAuthority },
        stop: async () => {
          await stopRunner();
          return {
            observation: current.invalidatedReason
              ? { recorder: 'lost', why: 'owner-session-lost' }
              : { recorder: 'confirmed' },
          };
        },
      });
    },
    cleanup: async () => {
      await stopRunner();
      return result.remotePath === undefined
        ? ({ status: 'cleaned' } as const)
        : await retireRunnerRecordingFile(host, device, {
            remotePath: result.remotePath,
            ...runnerFile,
            runnerAuthority: runnerOwnership.runnerAuthority,
          });
    },
  });
}

async function runAppleRecordingOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw asAppError(error, 'COMMAND_FAILED');
  }
}

function describeHostRecorderExit(label: string, result: HostCommandResult): string | undefined {
  // A termination record stop asked for comes back with the signal still attached and the exit code
  // normalized to 0 by the host, so checking the signal first would blame the recorder for our own
  // SIGTERM escalation.
  if (result.exitCode === 0) return undefined;
  return result.signal
    ? `${label} was killed by ${result.signal}`
    : `${label} exited with code ${result.exitCode}`;
}

// An unreadable file is the one export failure the recorder's exit explains: the next `record stop`
// re-reads the same settled exit and the same bytes, so it names the exit and the way out. Anything
// else the export path raised keeps its own verdict — a telemetry or transport failure a retry can fix
// must not be told to close the session.
function recorderExitEndedTheRecording(
  exportError: unknown,
  exit: string | undefined,
  result: HostCommandResult | undefined,
): unknown {
  const original = asAppError(exportError, 'COMMAND_FAILED');
  if (exit === undefined || result === undefined) return exportError;
  if (original.details?.reason !== SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason)
    return exportError;
  return new AppError(
    original.code,
    `${original.message}; ${exit}`,
    execFailureDetails(result, {
      ...(original.details ?? {}),
      ...(result.signal === undefined ? {} : { signal: result.signal }),
      retriable: false,
      hint:
        'The recorder exited before record stop, so the next record stop reads the same file. ' +
        'Close this session to release the device, then record again.',
    }),
  );
}

function runnerDescriptorMatchesDevice(
  device: DeviceInfo,
  remotePath: string | undefined,
): boolean {
  if (device.appleOs === 'macos') return remotePath === undefined;
  if (!isIosFamily(device)) return remotePath === undefined;
  return remotePath !== undefined && /^tmp\/agent-device-recording-\d+\.mp4$/.test(remotePath);
}

async function settleHostRecorderProcess(nativeProcess: ScreenRecordingBackgroundProcess) {
  await nativeProcess.terminate();
  return await nativeProcess.wait;
}

async function cleanupHostRecorderProcess(
  nativeProcess: ScreenRecordingBackgroundProcess,
): Promise<CleanupOutcome> {
  try {
    await settleHostRecorderProcess(nativeProcess);
    return { status: 'cleaned' };
  } catch (error) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
      message: error instanceof Error ? error.message : 'Apple host recorder cleanup failed',
    };
  }
}

function startResult(params: {
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  input: ScreenRecordingStartInput;
  descriptor: AppleRecordingDescriptor;
  snapshot: ScreenRecordingLiveSnapshot;
  finish(
    snapshot: ScreenRecordingLiveSnapshot,
    progress?: Parameters<ScreenRecordingLiveHandle['finish']>[0],
  ): Promise<FinishOutcome<ScreenRecordingCompletion>>;
  cleanup(): Promise<CleanupOutcome>;
}) {
  const { device, owner, input, descriptor, snapshot, finish, cleanup } = params;
  const handle = createScreenRecordingLiveHandle(snapshot, {
    finish,
    forceCleanup: cleanup,
  });
  return Object.freeze({
    pendingHandle: new PendingTransferGuard(handle),
    envelope: createAppleRecordingEnvelope({ device, owner, input, descriptor }),
  });
}

function snapshot(
  input: ScreenRecordingStartInput,
  backend: string,
  timing: Readonly<{
    recorderStartUptimeMs?: number;
    runnerSessionId?: string;
  }> = {},
  clockAnchor?: Readonly<{ wallClockAtMs: number; uptimeMs: number }>,
  recorderFallbackReason?: string,
): ScreenRecordingLiveSnapshot {
  const startedAt = Date.now();
  return Object.freeze({
    backend,
    outPath: input.outputPath,
    ...(input.clientOutputPath === undefined ? {} : { clientOutPath: input.clientOutputPath }),
    startedAt,
    scope: input.scope,
    showTouches: input.showTouches,
    recordOnlySession: input.recordOnlySession,
    ...(input.activeSessionApp === undefined ? {} : { activeSessionApp: input.activeSessionApp }),
    ...(input.exportQuality === undefined ? {} : { exportQuality: input.exportQuality }),
    ...(input.fps === undefined ? {} : { fps: input.fps }),
    gestureEvents: [],
    ...(clockAnchor === undefined
      ? {}
      : {
          gestureClockOriginAtMs: clockAnchor.wallClockAtMs,
          gestureClockOriginUptimeMs: clockAnchor.uptimeMs,
        }),
    ...(timing.recorderStartUptimeMs === undefined
      ? {}
      : {
          gestureClockOriginAtMs: startedAt,
          gestureClockOriginUptimeMs: timing.recorderStartUptimeMs,
          runnerStartedAtUptimeMs: timing.recorderStartUptimeMs,
        }),
    ...(timing.runnerSessionId === undefined ? {} : { runnerSessionId: timing.runnerSessionId }),
    ...(recorderFallbackReason === undefined ? {} : { recorderFallbackReason }),
  });
}
