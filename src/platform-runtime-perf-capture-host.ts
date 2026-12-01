import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import {
  type CleanupOutcome,
  type FinishOutcome,
  isConfirmedCleanup,
} from '@agent-device/contracts/durable-resource';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import {
  PERF_CAPTURE_RESOURCE_KIND,
  type PerfNativeCaptureSnapshot,
  type PerfNativeCaptureLiveHandle,
  type PerfNativeCaptureStartInput,
  type PerfNativeCaptureStartResult,
  type PerfRuntimeOperations,
} from '@agent-device/contracts/perf-runtime';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import type { ManagedProcessIdentity } from '@agent-device/contracts/platform-runtime-host';
import {
  createDurableResourceEnvelope,
  createRetryableCleanup,
  decodeDurableDescriptor,
  encodeDurableDescriptor,
} from '@agent-device/capture-kit';
import { deviceIdentity, isPublicPlatform, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type {
  AndroidNativePerfSession,
  AndroidNativePerfStartResult,
  AndroidNativePerfStopResult,
} from '@agent-device/platform-android/mechanics';
import type { AppleXctracePerfCapture } from '@agent-device/platform-apple/perf';
import {
  inspectManagedProcess,
  resolveManagedProcessIdentity,
  terminateManagedProcessSet,
} from './platform-runtime-screen-recording-process-host.ts';
import { loadAndroidMechanics } from './platform-runtime-android-mechanics.ts';

const loadAndroidPerf = loadAndroidMechanics;
const loadAppleXctrace = async () => await import('@agent-device/platform-apple/perf');

type PerfCaptureDescriptor =
  | Readonly<{
      family: 'apple';
      marker: ManagedProcessIdentity;
      capture: Omit<AppleXctracePerfCapture, 'child' | 'wait'>;
    }>
  | Readonly<{ family: 'android'; capture: AndroidNativePerfSession }>;

const perfCaptureDescriptorCodec: DurableDescriptorCodec<
  PerfCaptureDescriptor,
  typeof PERF_CAPTURE_RESOURCE_KIND
> = Object.freeze({
  resourceKind: PERF_CAPTURE_RESOURCE_KIND,
  version: 1,
  encode: (descriptor) => descriptor,
  decode: decodePerfCaptureDescriptor,
});

export async function startApplePerfCapture(
  device: DeviceInfo,
  owner: RuntimeOwnerRef,
  input: PerfNativeCaptureStartInput,
): Promise<PerfNativeCaptureStartResult> {
  if (input.kind !== 'xctrace') throw wrongNativeKind('Apple', 'xctrace', input.kind);
  const template =
    input.template ?? (input.mode === 'cpu-profile' ? 'Time Profiler' : 'Animation Hitches');
  const apple = await loadAppleXctrace();
  const capture = await apple.startAppleXctracePerfCapture({
    device,
    appBundleId: input.appId,
    mode: input.mode,
    template,
    outPath: input.outPath,
  });
  let marker: ManagedProcessIdentity | undefined;
  try {
    marker = await resolveManagedProcessIdentity(capture.child.pid ?? undefined);
    if (!marker) {
      throw new AppError('COMMAND_FAILED', 'Apple xctrace exposed no exact process identity');
    }
    return startedCaptureResult(
      device,
      owner,
      input,
      { family: 'apple', marker, capture: stripAppleCapture(capture) },
      createAppleCaptureHandle(capture),
      compactAppleCapture('started', capture),
    );
  } catch (error) {
    return await rollbackPerfStart(
      error,
      () => apple.cleanupAppleXctracePerfCapture(capture),
      marker
        ? {
            version: perfCaptureDescriptorCodec.version,
            body: { family: 'apple', marker, capture: stripAppleCapture(capture) },
          }
        : undefined,
    );
  }
}

export async function startAndroidPerfCapture(
  device: DeviceInfo,
  owner: RuntimeOwnerRef,
  input: PerfNativeCaptureStartInput,
): Promise<PerfNativeCaptureStartResult> {
  const android = await loadAndroidPerf();
  let capture: AndroidNativePerfStartResult;
  if (input.mode === 'cpu-profile') {
    if (input.kind !== 'simpleperf') throw wrongNativeKind('Android', 'simpleperf', input.kind);
    capture = await android.startAndroidSimpleperfProfile(device, input.appId, input.outPath);
  } else {
    if (input.kind !== 'perfetto') throw wrongNativeKind('Android', 'perfetto', input.kind);
    capture = await android.startAndroidPerfettoTrace(device, input.appId, input.outPath);
  }
  try {
    return startedCaptureResult(
      device,
      owner,
      input,
      { family: 'android', capture },
      createAndroidCaptureHandle(device, capture),
      compactAndroidCapture(capture),
    );
  } catch (error) {
    return await rollbackPerfStart(
      error,
      () => android.cleanupAndroidNativePerfSession(device, capture),
      { version: perfCaptureDescriptorCodec.version, body: { family: 'android', capture } },
    );
  }
}

async function rollbackPerfStart(
  failure: unknown,
  cleanup: () => Promise<unknown>,
  descriptor: PerfNativeCaptureStartResult['envelope']['descriptor'] | undefined,
): Promise<never> {
  try {
    await cleanup();
  } catch (error) {
    throw new AppError(
      failure instanceof AppError ? failure.code : 'COMMAND_FAILED',
      failure instanceof Error ? failure.message : String(failure),
      {
        ...(failure instanceof AppError ? failure.details : {}),
        reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
        cleanup: cleanupPending(error),
        descriptor,
      },
      failure,
    );
  }
  throw failure;
}

function startedCaptureResult(
  device: DeviceInfo,
  owner: RuntimeOwnerRef,
  input: PerfNativeCaptureStartInput,
  descriptor: PerfCaptureDescriptor,
  handle: PerfNativeCaptureLiveHandle,
  response: PerfNativeCaptureSnapshot,
): PerfNativeCaptureStartResult {
  return Object.freeze({
    pendingHandle: new PendingTransferGuard(handle),
    envelope: createDurableResourceEnvelope({
      resourceKind: PERF_CAPTURE_RESOURCE_KIND,
      sessionId: input.sessionId,
      device: deviceIdentity(device),
      owner,
      fence: input.fence,
      lifecycle: 'open',
      descriptor: encodeDurableDescriptor(perfCaptureDescriptorCodec, descriptor),
    }),
    response,
  });
}

function createAppleCaptureHandle(capture: AppleXctracePerfCapture): PerfNativeCaptureLiveHandle {
  return createCaptureHandle({
    initialOutPath: capture.outPath,
    inspect: () => compactAppleCapture('started', capture),
    finish: async (outPath) =>
      await loadAppleXctrace().then(async (apple) => {
        const result = await apple.stopAppleXctracePerfCapture(capture, outPath);
        return compactAppleCapture('stopped', result);
      }),
    cleanup: async () =>
      await loadAppleXctrace().then(async (apple) => {
        await apple.cleanupAppleXctracePerfCapture(capture);
      }),
  });
}

function createAndroidCaptureHandle(
  device: DeviceInfo,
  capture: AndroidNativePerfStartResult,
): PerfNativeCaptureLiveHandle {
  return createCaptureHandle({
    initialOutPath: capture.outPath,
    inspect: () => compactAndroidCapture(capture),
    finish: async (outPath) => {
      const android = await loadAndroidPerf();
      const result =
        capture.kind === 'simpleperf'
          ? await android.stopAndroidSimpleperfProfile(device, capture, outPath)
          : await android.stopAndroidPerfettoTrace(device, capture, outPath);
      return compactAndroidCapture(result);
    },
    // After a collected stop the profiler's exit is already proven, so the teardown only removes
    // the device artifact and never signals a pid the device may have handed to another process.
    cleanup: async (stopped) => {
      const android = await loadAndroidPerf();
      await android.cleanupAndroidNativePerfSession(
        device,
        stopped ? { ...capture, state: 'stopped' } : capture,
      );
    },
  });
}

function createCaptureHandle(
  steps: Readonly<{
    initialOutPath: string;
    inspect(): PerfNativeCaptureSnapshot;
    finish(outPath: string): Promise<PerfNativeCaptureSnapshot>;
    /** `stopped` is set once a stop collected the capture, which proved the profiler gone. */
    cleanup(stopped: boolean): Promise<void>;
  }>,
): PerfNativeCaptureLiveHandle {
  let outPath = steps.initialOutPath;
  let collected: Promise<PerfNativeCaptureSnapshot> | undefined;
  let stopped = false;
  const cleanup = createRetryableCleanup(
    async (): Promise<CleanupOutcome> =>
      await steps.cleanup(stopped).then(() => ({ status: 'cleaned' }) as const, cleanupPending),
    assertCleanup,
  );
  return Object.freeze({
    inspect: steps.inspect,
    setOutputPath: (value: string) => {
      outPath = value;
    },
    finish: async (): Promise<FinishOutcome<PerfNativeCaptureSnapshot>> => {
      // Only a collected capture stays memoized. A stop the profiler refused has to be re-driven by
      // the next `perf stop`, which re-pulls the artifact ADR 0024 rule 6 leaves on the device.
      collected ??= steps.finish(outPath).catch((error: unknown) => {
        collected = undefined;
        throw error;
      });
      const result = await collected;
      stopped = true;
      // The checked teardown confirms the profiler and its device artifact are gone; until it does,
      // the pulled capture is kept and the next stop repeats only the teardown.
      const teardown = await cleanup.forceCleanup();
      return isConfirmedCleanup(teardown)
        ? { status: 'completed', result, cleanup: teardown }
        : teardown;
    },
    ...cleanup,
  });
}

export async function cleanupApplePerfCaptureDescriptor(
  envelope: Parameters<PerfRuntimeOperations['perfNativeCaptureCleanup']>[0]['envelope'],
): Promise<CleanupOutcome> {
  const decoded = decodeDurableDescriptor(envelope, perfCaptureDescriptorCodec);
  if (decoded.status !== 'decoded' || decoded.descriptor.family !== 'apple') {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
    };
  }
  const ownership = await inspectManagedProcess(decoded.descriptor.marker);
  if (ownership === 'ownership-lost') {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
    };
  }
  if (ownership === 'missing') return { status: 'already-missing' };
  const stopped = await terminateManagedProcessSet([decoded.descriptor.marker]);
  if (stopped === 'terminated') return { status: 'cleaned' };
  if (stopped === 'already-missing') return { status: 'already-missing' };
  return { status: 'cleanup-pending', reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason };
}

export async function inspectApplePerfCaptureDescriptor(
  envelope: Parameters<PerfRuntimeOperations['perfNativeCaptureReattach']>[0]['envelope'],
): ReturnType<PerfRuntimeOperations['perfNativeCaptureReattach']> {
  const decoded = decodeDurableDescriptor(envelope, perfCaptureDescriptorCodec);
  if (decoded.status !== 'decoded') return decoded;
  if (decoded.descriptor.family !== 'apple') {
    return { status: 'unreattachable', reason: DURABLE_RESOURCE_REASONS.descriptorInvalid.reason };
  }
  const ownership = await inspectManagedProcess(decoded.descriptor.marker);
  if (ownership === 'owned-alive') {
    return {
      status: 'unreattachable',
      reason: DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
    };
  }
  if (ownership === 'ownership-lost') {
    return { status: 'unreattachable', reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason };
  }
  return { status: 'missing' };
}

export async function inspectAndroidPerfCaptureDescriptor(
  envelope: Parameters<PerfRuntimeOperations['perfNativeCaptureReattach']>[0]['envelope'],
): ReturnType<PerfRuntimeOperations['perfNativeCaptureReattach']> {
  const decoded = decodeDurableDescriptor(envelope, perfCaptureDescriptorCodec);
  if (decoded.status !== 'decoded') return decoded;
  return decoded.descriptor.family === 'android'
    ? { status: 'unreattachable', reason: DURABLE_RESOURCE_REASONS.transportNotReattachable.reason }
    : { status: 'unreattachable', reason: DURABLE_RESOURCE_REASONS.descriptorInvalid.reason };
}

export async function cleanupAndroidPerfCaptureDescriptor(
  device: DeviceInfo,
  envelope: Parameters<PerfRuntimeOperations['perfNativeCaptureCleanup']>[0]['envelope'],
): Promise<CleanupOutcome> {
  const decoded = decodeDurableDescriptor(envelope, perfCaptureDescriptorCodec);
  if (decoded.status !== 'decoded' || decoded.descriptor.family !== 'android') {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
    };
  }
  try {
    const android = await loadAndroidPerf();
    await android.cleanupAndroidNativePerfSession(device, decoded.descriptor.capture);
    return { status: 'cleaned' };
  } catch (error) {
    return cleanupPending(error);
  }
}

function stripAppleCapture(
  capture: AppleXctracePerfCapture,
): Omit<AppleXctracePerfCapture, 'child' | 'wait'> {
  const { child: _child, wait: _wait, ...descriptor } = capture;
  return descriptor;
}

function compactAppleCapture(
  state: 'started' | 'stopped',
  result: Omit<AppleXctracePerfCapture, 'child' | 'wait'> & { endedAt?: string },
): PerfNativeCaptureSnapshot {
  return {
    perf: state,
    kind: result.kind,
    mode: result.mode,
    template: result.template,
    outPath: result.outPath,
    appBundleId: result.appBundleId,
    deviceId: result.deviceId,
    platform: result.platform,
    targetPids: result.targetPids,
    targetProcesses: result.targetProcesses,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
  };
}

function compactAndroidCapture(
  result: AndroidNativePerfStartResult | AndroidNativePerfStopResult,
): PerfNativeCaptureSnapshot {
  const common = {
    action: result.action,
    platform: 'android',
    type: result.type,
    packageName: result.packageName,
    appPid: result.appPid,
    profilerPid: result.profilerPid,
    state: result.state,
    startedAt: new Date(result.startedAt).toISOString(),
    stoppedAt:
      typeof result.stoppedAt === 'number' ? new Date(result.stoppedAt).toISOString() : undefined,
    outPath: result.outPath,
    sizeBytes: result.sizeBytes,
    remotePath: result.remotePath,
    method: result.method,
    message: result.message,
    ...(result.action === 'stop' ? { durationMs: result.durationMs, summary: result.summary } : {}),
  };
  return result.kind === 'simpleperf'
    ? { ...common, kind: 'simpleperf', mode: 'cpu-profile' }
    : { ...common, kind: 'perfetto', mode: 'trace' };
}

function cleanupPending(error: unknown): CleanupOutcome {
  return {
    status: 'cleanup-pending',
    reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
    message: error instanceof Error ? error.message : String(error),
  };
}

function assertCleanup(outcome: CleanupOutcome): void {
  if (outcome.status !== 'cleanup-pending') return;
  throw new AppError(
    'COMMAND_FAILED',
    outcome.message ?? 'Perf capture cleanup could not be confirmed',
    { reason: outcome.reason },
  );
}

function wrongNativeKind(platform: string, expected: string, received: string): AppError {
  return new AppError(
    'INVALID_ARGS',
    `${platform} native perf requires --kind ${expected}, not ${received}`,
  );
}

function decodePerfCaptureDescriptor(
  body: Record<string, unknown>,
): ReturnType<typeof perfCaptureDescriptorCodec.decode> {
  if (body.family === 'android' && isAndroidPerfSession(body.capture)) {
    return { status: 'decoded', descriptor: { family: 'android', capture: body.capture } };
  }
  if (
    body.family === 'apple' &&
    isApplePerfCapture(body.capture) &&
    isManagedProcessIdentity(body.marker)
  ) {
    return {
      status: 'decoded',
      descriptor: { family: 'apple', capture: body.capture, marker: body.marker },
    };
  }
  return { status: 'invalid', message: 'Perf capture descriptor body is invalid' };
}

function isAndroidPerfSession(value: unknown): value is AndroidNativePerfSession {
  if (!isRecord(value)) return false;
  return (
    isAndroidPerfKindAndType(value.kind, value.type) &&
    hasStringFields(value, ['packageName', 'appPid', 'profilerPid', 'remotePath', 'outPath']) &&
    typeof value.startedAt === 'number' &&
    isPerfCaptureState(value.state) &&
    hasOptionalNumberFields(value, ['stoppedAt', 'sizeBytes'])
  );
}

function isAndroidPerfKindAndType(kind: unknown, type: unknown): boolean {
  return (
    (kind === 'simpleperf' && type === 'cpu-profile') || (kind === 'perfetto' && type === 'trace')
  );
}

function isPerfCaptureState(value: unknown): boolean {
  return value === 'running' || value === 'stopped';
}

function isApplePerfCapture(
  value: unknown,
): value is Omit<AppleXctracePerfCapture, 'child' | 'wait'> {
  return (
    isRecord(value) &&
    value.kind === 'xctrace' &&
    (value.mode === 'cpu-profile' || value.mode === 'trace') &&
    hasStringFields(value, ['template', 'outPath', 'appBundleId', 'deviceId', 'startedAt']) &&
    isPublicPlatform(value.platform) &&
    isStringArray(value.targetProcesses) &&
    isNumberArray(value.targetPids)
  );
}

function hasStringFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every((field) => typeof value[field] === 'string');
}

function hasOptionalNumberFields(
  value: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  return fields.every((field) => value[field] === undefined || typeof value[field] === 'number');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'number');
}

function isManagedProcessIdentity(value: unknown): value is ManagedProcessIdentity {
  return (
    isRecord(value) &&
    typeof value.pid === 'number' &&
    typeof value.startTime === 'string' &&
    typeof value.command === 'string'
  );
}
