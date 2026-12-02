import { DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type {
  CleanupOutcome,
  ReattachOutcome,
  ResourceUnreattachableReason,
} from '@agent-device/contracts/durable-resource';
import type {
  DurableDescriptorCodec,
  DurableResourceEnvelope,
} from '@agent-device/contracts/durable-resource-envelope';
import type {
  ManagedProcessIdentity,
  OwnedProcessRecordScope,
} from '@agent-device/contracts/platform-runtime-host';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import type {
  AppleRunnerRecordingRetirement,
  ScreenRecordingRuntimeHost,
} from '@agent-device/contracts/screen-recording-runtime-host';
import { isRecord } from '@agent-device/kernel/record';
import {
  SCREEN_RECORDING_RESOURCE_KIND,
  type ScreenRecordingCompletion,
  type ScreenRecordingLiveHandle,
  type ScreenRecordingLiveSnapshot,
  type ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { createOpenResourceEnvelope, encodeDurableDescriptor } from '@agent-device/capture-kit';
import {
  RECORDING_FACTS_KEYS,
  recordingFactsAreValid,
} from '@agent-device/capture-kit/recording-facts';
import type { RecordingStopProgress } from '@agent-device/contracts/recording-stop-progress';
import {
  journalsRecordingVideo,
  readStopCheckpoints,
} from '@agent-device/capture-kit/recording-stop-sequence';

export type AppleScreenRecordingOperationHost = Readonly<{
  screenRecording: Pick<
    ScreenRecordingRuntimeHost,
    'apple' | 'finalize' | 'outputs' | 'ownedProcesses'
  >;
}>;

/**
 * The export a host recording owes its caller, durable so a `record stop` that lost its daemon
 * mid-export can still produce it. These are the caller-facing facts of the live snapshot, never the
 * recorder's: `outPath` is the path the caller asked for, which is not the descriptor's `outputPath`
 * (that one is where the host recorder writes), and `startedAt` is the launch the duration is measured from.
 *
 * A manifest written before these coordinates existed cannot name an export it never recorded, so
 * the field stays optional and its absence is answered exactly as such a manifest was answered then.
 */
/** The live-snapshot keys a recovered export is described by, which is the caller's own request. */
const HOST_RECORDER_EXPORT_KEYS = [
  'outPath',
  'startedAt',
  'clientOutPath',
  ...RECORDING_FACTS_KEYS,
] as const;

export type AppleHostRecorderExportCoordinates = Pick<
  ScreenRecordingLiveSnapshot,
  (typeof HOST_RECORDER_EXPORT_KEYS)[number]
>;

/** The host recorders: `simctl recordVideo` for a simulator, USB screen capture for a cabled iOS device. */
export type AppleHostRecorderBackend = 'simctl' | 'usb-capture';

export type AppleRecordingDescriptor =
  | Readonly<{
      backend: AppleHostRecorderBackend;
      outputPath: string;
      processes: readonly ManagedProcessIdentity[];
      recording?: AppleHostRecorderExportCoordinates;
    }>
  | Readonly<{
      backend: 'runner';
      outputPath: string;
      appBundleId: string;
      runnerSessionId: string;
      runnerAuthority: 'local-lease' | 'scoped-provider';
      remotePath?: string;
      /** The app container the runner wrote `remotePath` in, when the runner reported it. */
      runnerContainer?: string;
      /** The export a stop that lost its daemon after journaling video still owes its caller. */
      recording?: AppleHostRecorderExportCoordinates;
    }>;

type AppleRecordingDescriptorCodec = DurableDescriptorCodec<
  AppleRecordingDescriptor,
  typeof SCREEN_RECORDING_RESOURCE_KIND
>;

const encodeAppleRecordingDescriptor: AppleRecordingDescriptorCodec['encode'] = (descriptor) => {
  if (descriptor.backend !== 'runner') {
    const encoded: ReturnType<AppleRecordingDescriptorCodec['encode']> = {
      backend: descriptor.backend,
      outputPath: descriptor.outputPath,
      processes: descriptor.processes.map((process) => ({ ...process })),
      ...(descriptor.recording === undefined ? {} : { recording: { ...descriptor.recording } }),
    };
    return encoded;
  }
  const encoded: ReturnType<AppleRecordingDescriptorCodec['encode']> = {
    backend: descriptor.backend,
    outputPath: descriptor.outputPath,
    appBundleId: descriptor.appBundleId,
    runnerSessionId: descriptor.runnerSessionId,
    runnerAuthority: descriptor.runnerAuthority,
    ...(descriptor.remotePath === undefined ? {} : { remotePath: descriptor.remotePath }),
    ...(descriptor.runnerContainer === undefined
      ? {}
      : { runnerContainer: descriptor.runnerContainer }),
    ...(descriptor.recording === undefined ? {} : { recording: { ...descriptor.recording } }),
  };
  return encoded;
};

const descriptorCodec: AppleRecordingDescriptorCodec = Object.freeze({
  resourceKind: SCREEN_RECORDING_RESOURCE_KIND,
  version: 1,
  encode: encodeAppleRecordingDescriptor,
  decode: (body) => decodeAppleRecordingDescriptor(body),
});

export function createAppleRecordingEnvelope(params: {
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  input: ScreenRecordingStartInput;
  descriptor: AppleRecordingDescriptor;
}) {
  return createOpenResourceEnvelope(SCREEN_RECORDING_RESOURCE_KIND, {
    ...params,
    descriptor: encodeDurableDescriptor(descriptorCodec, params.descriptor),
  });
}

/**
 * The part of a live snapshot that outlives its daemon. What the recorder's own process held — gesture
 * events, the touch reference frame, a runner's clock — is deliberately absent: recovery cannot invent
 * it, and a recovered export states what it could not honour instead of pretending otherwise.
 */
export function hostRecorderExportCoordinates(
  snapshot: ScreenRecordingLiveSnapshot,
): AppleHostRecorderExportCoordinates {
  const coordinates: Partial<AppleHostRecorderExportCoordinates> = {};
  for (const key of HOST_RECORDER_EXPORT_KEYS) {
    if (snapshot[key] !== undefined) Object.assign(coordinates, { [key]: snapshot[key] });
  }
  return coordinates as AppleHostRecorderExportCoordinates;
}

export async function cleanupAppleRecording(
  host: AppleScreenRecordingOperationHost,
  device: DeviceInfo,
  body: Parameters<AppleRecordingDescriptorCodec['decode']>[0],
  sessionId?: string,
): Promise<CleanupOutcome> {
  const decoded = descriptorCodec.decode(body);
  if (decoded.status !== 'decoded' || !descriptorMatchesAppleDevice(device, decoded.descriptor)) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
    };
  }
  if (decoded.descriptor.backend !== 'runner') {
    return await cleanupHostRecorder(host, decoded.descriptor.processes, sessionId);
  }
  return await cleanupRunner(host, device, decoded.descriptor);
}

async function cleanupHostRecorder(
  host: AppleScreenRecordingOperationHost,
  processes: readonly ManagedProcessIdentity[],
  sessionId?: string,
): Promise<CleanupOutcome> {
  const ownership = await Promise.all(
    processes.map(async (marker) => await host.screenRecording.apple.inspectProcess(marker)),
  );
  if (ownership.includes('ownership-lost')) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
    };
  }
  if (ownership.every((value) => value === 'missing')) {
    if (sessionId !== undefined) {
      host.screenRecording.ownedProcesses.clear(sessionScope(sessionId));
    }
    return { status: 'already-missing' };
  }
  const outcomes = await Promise.all(
    processes.flatMap((marker, index) =>
      ownership[index] === 'owned-alive'
        ? [host.screenRecording.apple.terminateProcess(marker)]
        : [],
    ),
  );
  if (outcomes.includes('ownership-lost')) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
    };
  }
  if (sessionId !== undefined) {
    host.screenRecording.ownedProcesses.clear(sessionScope(sessionId));
  }
  return outcomes.every((outcome) => outcome === 'already-missing')
    ? { status: 'already-missing' }
    : { status: 'cleaned' };
}

function sessionScope(sessionId: string): OwnedProcessRecordScope {
  return { kind: 'session', sessionId };
}

async function cleanupRunner(
  host: AppleScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: Extract<AppleRecordingDescriptor, { backend: 'runner' }>,
): Promise<CleanupOutcome> {
  try {
    const ownership = await host.screenRecording.apple.inspectRunner(
      device,
      descriptor.runnerSessionId,
      descriptor.runnerAuthority,
    );
    if (ownership === 'owned-alive') {
      await host.screenRecording.apple.runRunner(device, {
        kind: 'stop',
        appBundleId: descriptor.appBundleId,
        runnerSessionId: descriptor.runnerSessionId,
        runnerAuthority: descriptor.runnerAuthority,
      });
    }
    // A recorder ends with its runner session, so a missing or replaced session leaves only the file
    // it wrote on the device, which the runner now serving the device may remove by its exact path.
    if (descriptor.remotePath !== undefined) {
      return await retireRunnerRecordingFile(host, device, {
        ...descriptor,
        remotePath: descriptor.remotePath,
      });
    }
    if (ownership === 'missing') return { status: 'already-missing' };
    if (ownership === 'ownership-lost') {
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      };
    }
    return { status: 'cleaned' };
  } catch (error) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
      message: error instanceof Error ? error.message : 'Apple recording cleanup failed',
    };
  }
}

/**
 * Removes the runner's recording file at the exact path, and in the container, the descriptor names.
 * Only the runner's own `removed`, or `absent` for the recording's own container, confirms the file is
 * gone: a missing runner session, or a stop the runner acknowledged, says nothing about the file, so
 * every other answer keeps the record pending.
 */
export async function retireRunnerRecordingFile(
  host: AppleScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: Readonly<{
    remotePath: string;
    runnerContainer?: string;
    runnerAuthority: 'local-lease' | 'scoped-provider';
  }>,
): Promise<CleanupOutcome> {
  let retirement: AppleRunnerRecordingRetirement | undefined;
  try {
    ({ retirement } = await host.screenRecording.apple.runRunner(device, {
      kind: 'retire',
      remotePath: descriptor.remotePath,
      ...(descriptor.runnerContainer === undefined
        ? {}
        : { runnerContainer: descriptor.runnerContainer }),
      runnerAuthority: descriptor.runnerAuthority,
    }));
  } catch (error) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
      message: error instanceof Error ? error.message : 'Apple runner recording removal failed',
    };
  }
  switch (retirement) {
    case 'removed':
      return { status: 'cleaned' };
    case 'absent':
      return { status: 'already-missing' };
    case 'ownership-lost':
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
        message: 'Another runner authority or app container now serves this device.',
      };
    case 'other-container':
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
        message:
          `The runner on this device serves another app container than ${descriptor.runnerContainer}, ` +
          `which wrote ${descriptor.remotePath}, so no runner here can remove it.`,
      };
    case 'container-unproven':
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
        message:
          `The recording record names no runner container for ${descriptor.remotePath}, so no ` +
          'runner can confirm its removal.',
      };
    case 'runner-update-required':
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.runnerUpdateRequired.reason,
        message:
          'The Apple runner on this device, or the provider transport that hosts it, cannot remove ' +
          'the recording file it wrote, so the recording record is kept.',
      };
    default:
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
        message: 'The Apple runner answered the recording removal without a result.',
      };
  }
}

/** What a recovered host-recorder export needs besides the coordinates its manifest kept. */
export type AppleHostRecorderExportRestore = Readonly<{
  backend: AppleHostRecorderBackend;
  recording: AppleHostRecorderExportCoordinates;
  /** The file the host recorder wrote, or the copy a first attempt already collected. */
  nativePath: string;
  cleanup(): Promise<CleanupOutcome>;
}>;

/** What a recovered runner export needs: its coordinates and the exact device file it still owes. */
export type AppleRunnerExportRestore = Readonly<{
  recording: AppleHostRecorderExportCoordinates;
  remotePath: string;
  runnerContainer?: string;
  runnerAuthority: 'local-lease' | 'scoped-provider';
}>;

/**
 * What an envelope allows next. `restore-export` and `restore-runner-export` are the answers when the
 * export is still reachable from what the record journaled: recovery holds the facts and runs no stop,
 * so the runtime that owns the stop sequence builds the handle from them.
 */
export type AppleRecordingReattachment =
  | ReattachOutcome<ScreenRecordingLiveHandle, ScreenRecordingCompletion>
  | (AppleHostRecorderExportRestore & Readonly<{ status: 'restore-export' }>)
  | (AppleRunnerExportRestore & Readonly<{ status: 'restore-runner-export' }>);

export async function reattachAppleRecording(
  params: Readonly<{
    host: AppleScreenRecordingOperationHost;
    device: DeviceInfo;
    envelope: DurableResourceEnvelope<typeof SCREEN_RECORDING_RESOURCE_KIND>;
  }>,
): Promise<AppleRecordingReattachment> {
  const { host, device, envelope } = params;
  const decoded = descriptorCodec.decode(envelope.descriptor.body);
  if (decoded.status !== 'decoded') {
    return unreattachableAppleRecording(
      DURABLE_RESOURCE_REASONS.descriptorInvalid.reason,
      decoded.message,
    );
  }
  if (!descriptorMatchesAppleDevice(device, decoded.descriptor)) {
    return unreattachableAppleRecording(
      DURABLE_RESOURCE_REASONS.descriptorInvalid.reason,
      'Apple screen-recording descriptor does not match the bound device.',
    );
  }
  return decoded.descriptor.backend === 'runner'
    ? await reattachRunnerRecording(host, device, decoded.descriptor, envelope)
    : await reattachHostRecording(params, decoded.descriptor);
}

/**
 * A host recorder (`simctl` or `usb-capture`) that is proven gone is the ordinary state of a recording
 * whose daemon died, and it says nothing about what the export can still become (ADR 0024 2.2). So the answer comes from what a
 * resumed stop would still have to read: nothing when the first attempt journaled a finalization, that
 * copy when it journaled one, and otherwise the recorder's own file. Nothing reachable is reported as a
 * loss.
 */
async function reattachHostRecording(
  params: Readonly<{
    host: AppleScreenRecordingOperationHost;
    envelope: DurableResourceEnvelope<typeof SCREEN_RECORDING_RESOURCE_KIND>;
  }>,
  descriptor: Extract<AppleRecordingDescriptor, { backend: AppleHostRecorderBackend }>,
): Promise<AppleRecordingReattachment> {
  const ownership = await Promise.all(
    descriptor.processes.map(
      async (marker) => await params.host.screenRecording.apple.inspectProcess(marker),
    ),
  );
  if (!ownership.every((value) => value === 'missing')) {
    return unreattachableAppleRecording(
      DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
      ownership.includes('ownership-lost')
        ? 'Apple recording ownership no longer matches the durable descriptor.'
        : 'Apple screen recordings require exact cleanup after daemon restart.',
    );
  }
  const { recording } = descriptor;
  const source = resumedExportSource(
    readStopCheckpoints(params.envelope.metadata),
    descriptor.outputPath,
  );
  if (
    recording === undefined ||
    (source !== undefined && !(await recordingRemains(params.host, source)))
  ) {
    return { status: 'missing' };
  }
  return {
    status: 'restore-export',
    backend: descriptor.backend,
    recording,
    nativePath: descriptor.outputPath,
    cleanup: async () =>
      await cleanupHostRecorder(params.host, descriptor.processes, params.envelope.sessionId),
  };
}

/**
 * The file a resumed stop will still read, or `undefined` when it will read none. A journaled
 * finalization is replayed as it stands and its copy is then discarded, a step that tolerates the copy
 * already being gone; a journaled copy is what `finalize` runs from; and a stop that journaled neither
 * collects from the recorder's own path again.
 */
function resumedExportSource(
  learned: RecordingStopProgress,
  nativePath: string,
): string | undefined {
  if (learned.finalization !== undefined) return undefined;
  return learned.collectedPath ?? nativePath;
}

async function reattachRunnerRecording(
  host: AppleScreenRecordingOperationHost,
  device: DeviceInfo,
  descriptor: Extract<AppleRecordingDescriptor, { backend: 'runner' }>,
  envelope: DurableResourceEnvelope<typeof SCREEN_RECORDING_RESOURCE_KIND>,
): Promise<AppleRecordingReattachment> {
  const { remotePath, recording, runnerContainer, runnerAuthority } = descriptor;
  // A stop that journaled a collected copy or an export already ended the recorder: its export is
  // finished from the journal and the device file retired before the record completes.
  if (
    remotePath !== undefined &&
    recording !== undefined &&
    journalsRecordingVideo(envelope.metadata)
  ) {
    return {
      status: 'restore-runner-export',
      recording,
      remotePath,
      ...(runnerContainer === undefined ? {} : { runnerContainer }),
      runnerAuthority,
    };
  }
  const ownership = await host.screenRecording.apple.inspectRunner(
    device,
    descriptor.runnerSessionId,
    descriptor.runnerAuthority,
  );
  // A device recording's file outlives its runner session, so only cleanup can settle it.
  if (ownership === 'missing' && descriptor.remotePath === undefined) return { status: 'missing' };
  return unreattachableAppleRecording(
    DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
    ownership === 'ownership-lost'
      ? 'Apple recording ownership no longer matches the durable descriptor.'
      : 'Apple screen recordings require exact cleanup after daemon restart.',
  );
}

/**
 * Whether the recorder's own file can still become an export. The container sniff is the read-only
 * probe the stop itself runs on its collected copy, and it is the most this step can promise: a file
 * that fails it is exactly the recording a retry would refuse, so nothing is offered for it.
 */
/**
 * Whether a file the resumed stop would read can still become an export. The container sniff is the
 * read-only probe the stop itself runs on that file, and it is the most this step can promise: a file
 * that fails it is exactly the recording a retry would refuse.
 */
async function recordingRemains(
  host: AppleScreenRecordingOperationHost,
  outputPath: string,
): Promise<boolean> {
  try {
    await host.screenRecording.finalize.sniff({ outputPath });
    return true;
  } catch {
    return false;
  }
}

function unreattachableAppleRecording(
  reason: ResourceUnreattachableReason,
  message: string,
): AppleRecordingReattachment {
  return { status: 'unreattachable', reason, message };
}

function decodeAppleRecordingDescriptor(
  body: Parameters<AppleRecordingDescriptorCodec['decode']>[0],
) {
  if (typeof body.outputPath !== 'string' || body.outputPath.length === 0)
    return invalidDescriptor();
  if (body.backend === 'simctl' || body.backend === 'usb-capture') {
    return decodeHostRecorderDescriptor(body, body.backend, body.outputPath);
  }
  if (body.backend === 'runner') return decodeRunnerDescriptor(body, body.outputPath);
  return invalidDescriptor();
}

function decodeHostRecorderDescriptor(
  body: Record<string, unknown>,
  backend: AppleHostRecorderBackend,
  outputPath: string,
) {
  const processes = decodeProcessIdentities(body.processes);
  const recording = readHostRecorderExportCoordinates(body.recording);
  if (!processes || recording === 'invalid') return invalidDescriptor();
  return {
    status: 'decoded' as const,
    descriptor: Object.freeze({
      backend,
      outputPath,
      processes,
      ...(recording === undefined ? {} : { recording }),
    }),
  } as const;
}

/**
 * What the durable coordinates have to say for themselves. `invalid` is a manifest whose recording
 * facet cannot be trusted, which is answered exactly like any other unreadable descriptor: no
 * reattach, no cleanup, the record stays for a human.
 */
function readHostRecorderExportCoordinates(
  value: unknown,
): AppleHostRecorderExportCoordinates | undefined | 'invalid' {
  if (value === undefined) return undefined;
  return isRecord(value) && isWholeExportCoordinates(value)
    ? Object.freeze(value as unknown as AppleHostRecorderExportCoordinates)
    : 'invalid';
}

/** The facts a recovered export computes on rather than repeats, whole or absent. */
function isWholeExportCoordinates(
  value: Record<string, unknown>,
): value is AppleHostRecorderExportCoordinates {
  return (
    isNonemptyString(value.outPath) &&
    isFiniteNumber(value.startedAt) &&
    isOptionalText(value.clientOutPath) &&
    recordingFactsAreValid(value)
  );
}

function decodeRunnerDescriptor(body: Record<string, unknown>, outputPath: string) {
  if (!isNonemptyString(body.appBundleId)) return invalidDescriptor();
  if (!isNonemptyString(body.runnerSessionId)) return invalidDescriptor();
  if (!isRunnerAuthority(body.runnerAuthority)) return invalidDescriptor();
  if (!isOptionalCanonicalRemotePath(body.remotePath)) return invalidDescriptor();
  if (!isOptionalText(body.runnerContainer)) return invalidDescriptor();
  const recording = readHostRecorderExportCoordinates(body.recording);
  if (recording === 'invalid') return invalidDescriptor();
  return {
    status: 'decoded',
    descriptor: Object.freeze({
      backend: 'runner',
      outputPath,
      appBundleId: body.appBundleId,
      runnerSessionId: body.runnerSessionId,
      runnerAuthority: body.runnerAuthority,
      ...(body.remotePath === undefined ? {} : { remotePath: body.remotePath }),
      ...(body.runnerContainer === undefined ? {} : { runnerContainer: body.runnerContainer }),
      ...(recording === undefined ? {} : { recording }),
    }),
  } as const;
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isNonemptyString(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRunnerAuthority(value: unknown): value is 'local-lease' | 'scoped-provider' {
  return value === 'local-lease' || value === 'scoped-provider';
}

function isOptionalCanonicalRemotePath(value: unknown): value is string | undefined {
  return value === undefined || isCanonicalRunnerRemotePath(value);
}

function isCanonicalRunnerRemotePath(value: unknown): value is string {
  return typeof value === 'string' && /^tmp\/agent-device-recording-\d+\.mp4$/.test(value);
}

function descriptorMatchesAppleDevice(
  device: DeviceInfo,
  descriptor: AppleRecordingDescriptor,
): boolean {
  if (device.kind === 'simulator') return descriptor.backend === 'simctl';
  if (descriptor.backend !== 'runner') {
    return (
      descriptor.backend === 'usb-capture' &&
      (device.appleOs === 'ios' || device.appleOs === 'ipados')
    );
  }
  if (device.appleOs === 'macos') return descriptor.remotePath === undefined;
  return isIosFamily(device)
    ? descriptor.remotePath !== undefined && isCanonicalRunnerRemotePath(descriptor.remotePath)
    : descriptor.remotePath === undefined;
}

function decodeProcessIdentities(value: unknown): readonly ManagedProcessIdentity[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const processes = value.filter(
    (candidate): candidate is ManagedProcessIdentity =>
      typeof candidate === 'object' &&
      candidate !== null &&
      Number.isInteger((candidate as { pid?: unknown }).pid) &&
      ((candidate as { pid: number }).pid ?? 0) > 0 &&
      typeof (candidate as { startTime?: unknown }).startTime === 'string' &&
      (candidate as { startTime: string }).startTime.length > 0 &&
      typeof (candidate as { command?: unknown }).command === 'string' &&
      (candidate as { command: string }).command.length > 0,
  );
  return processes.length === value.length ? Object.freeze([...processes]) : undefined;
}

function invalidDescriptor() {
  return { status: 'invalid', message: 'Invalid Apple screen-recording descriptor' } as const;
}
