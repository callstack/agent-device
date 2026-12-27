import type { PendingTransferGuard } from './async-lifecycle.ts';
import type { CleanupOutcome, LiveResourceHandle, ReattachOutcome } from './durable-resource.ts';
import type { DurableResourceEnvelope } from './durable-resource-envelope.ts';
import type { PerfKind } from './facades/observability.ts';
import type { ResourceOwnershipFence, RuntimeOperationFact } from './platform-runtime.ts';

export const PERF_CAPTURE_RESOURCE_KIND = 'perf-capture' as const;
export type PerfData = Readonly<Record<string, unknown>>;
export type PerfObservationInput = Readonly<{ appId?: string }>;
export type PerfMemorySnapshotInput = Readonly<{
  appId?: string;
  kind?: PerfKind;
  outPath?: string;
  artifactsDir: string;
}>;
export type PerfNativeCaptureMode = 'cpu-profile' | 'trace';
export type PerfNativeCaptureKind = 'xctrace' | 'simpleperf' | 'perfetto';
export type PerfNativeCaptureSnapshot = PerfData &
  (
    | Readonly<{ kind: 'xctrace'; mode: PerfNativeCaptureMode }>
    | Readonly<{ kind: 'simpleperf'; mode: 'cpu-profile' }>
    | Readonly<{ kind: 'perfetto'; mode: 'trace' }>
  );
export type PerfProfileHandoff = PerfData &
  (
    | Readonly<{
        kind: 'xctrace';
        mode: 'cpu-profile';
        outPath: string;
        template: string;
      }>
    | Readonly<{
        kind: 'simpleperf';
        mode: 'cpu-profile';
        outPath: string;
        packageName: string;
        appPid: string;
        profilerPid: string;
        remotePath: string;
        startedAt?: string;
        stoppedAt?: string;
        sizeBytes?: number;
      }>
  );
export type PerfNativeCaptureStartInput = Readonly<{
  sessionId: string;
  appId: string;
  mode: PerfNativeCaptureMode;
  kind: PerfNativeCaptureKind;
  template?: string;
  outPath: string;
  fence: ResourceOwnershipFence;
}>;
export type PerfNativeCaptureCompletion = PerfNativeCaptureSnapshot;
export type PerfNativeCaptureLiveHandle = LiveResourceHandle<PerfNativeCaptureCompletion> &
  Readonly<{
    inspect(): PerfNativeCaptureSnapshot;
    setOutputPath(outPath: string): void;
  }>;
export type PerfNativeCaptureStartResult = Readonly<{
  pendingHandle: PendingTransferGuard<PerfNativeCaptureLiveHandle>;
  envelope: DurableResourceEnvelope<typeof PERF_CAPTURE_RESOURCE_KIND>;
  response: PerfNativeCaptureSnapshot;
}>;
export type PerfNativeCaptureRecoveryInput = Readonly<{
  envelope: DurableResourceEnvelope<typeof PERF_CAPTURE_RESOURCE_KIND>;
}>;
export type PerfProfileReportInput = Readonly<{
  appId?: string;
  kind: 'xctrace' | 'simpleperf';
  tracePath: string;
  outPath: string;
  template?: string;
  profile?: PerfProfileHandoff;
}>;
export type PerfRuntimeOperations = Readonly<{
  perfFrames(input: PerfObservationInput): Promise<PerfData>;
  perfMemorySample(input: PerfObservationInput): Promise<PerfData>;
  perfMemorySnapshot(input: PerfMemorySnapshotInput): Promise<PerfData>;
  perfNativeCaptureStart(input: PerfNativeCaptureStartInput): Promise<PerfNativeCaptureStartResult>;
  perfNativeCaptureReattach(
    input: PerfNativeCaptureRecoveryInput,
  ): Promise<ReattachOutcome<PerfNativeCaptureLiveHandle, PerfNativeCaptureCompletion>>;
  perfNativeCaptureCleanup(input: PerfNativeCaptureRecoveryInput): Promise<CleanupOutcome>;
  perfProfileReport(input: PerfProfileReportInput): Promise<PerfData>;
}>;

/** A device group that a perf refusal hint names. */
export type PerfSupportTarget =
  | 'local iOS'
  | 'local tvOS'
  | 'macOS'
  | 'local Android'
  | 'HarmonyOS'
  | 'Limrun iOS'
  | 'Limrun Android';

const NATIVE_PERF_TARGETS = Object.freeze([
  'local iOS',
  'local tvOS',
  'macOS',
  'local Android',
] as const);
const SAMPLED_PERF_TARGETS = Object.freeze([
  ...NATIVE_PERF_TARGETS,
  'HarmonyOS',
  'Limrun Android',
] as const);
const MEMORY_PERF_TARGETS = Object.freeze([...SAMPLED_PERF_TARGETS, 'Limrun iOS'] as const);

/**
 * The device groups whose runtime facts admit each perf operation that a request starts. A refusal
 * hint names them. The capability-matrix guard compares each list with the declared facts.
 */
export const PERF_SUPPORT: Readonly<
  Record<
    | 'perfFrames'
    | 'perfMemorySample'
    | 'perfMemorySnapshot'
    | 'perfNativeCaptureStart'
    | 'perfProfileReport',
    readonly PerfSupportTarget[]
  >
> = Object.freeze({
  perfFrames: SAMPLED_PERF_TARGETS,
  perfMemorySample: MEMORY_PERF_TARGETS,
  perfMemorySnapshot: MEMORY_PERF_TARGETS,
  perfNativeCaptureStart: NATIVE_PERF_TARGETS,
  perfProfileReport: NATIVE_PERF_TARGETS,
});

export function perfRuntimeOperationFacts(
  cells: Readonly<{
    frames: RuntimeOperationFact;
    memorySample: RuntimeOperationFact;
    memorySnapshot: RuntimeOperationFact;
    nativeCapture: RuntimeOperationFact;
    profileReport: RuntimeOperationFact;
  }>,
): Readonly<{ [Key in keyof PerfRuntimeOperations]: RuntimeOperationFact }> {
  return Object.freeze({
    perfFrames: cells.frames,
    perfMemorySample: cells.memorySample,
    perfMemorySnapshot: cells.memorySnapshot,
    perfNativeCaptureStart: cells.nativeCapture,
    perfNativeCaptureReattach: cells.nativeCapture,
    perfNativeCaptureCleanup: cells.nativeCapture,
    perfProfileReport: cells.profileReport,
  });
}
