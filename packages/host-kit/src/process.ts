import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DarwinIdentityObserver } from './internal/host-process-types.ts';

export {
  type ConfirmedProcessStop,
  confirmedProcessStopDetails,
  type ConfirmedProcessStopDetails,
  describeUnconfirmedProcessStop,
  expandProcessTree,
  isProcessAlive,
  isProcessGroupAlive,
  isProcessZombie,
  judgeProcessIdentity,
  listHostProcessIdentities,
  listHostProcesses,
  PROCESS_STOP_REASONS,
  type ProcessStopReason,
  readConfirmedProcessStopDetails,
  readHostCpuArch,
  readHostCpuArchSync,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessIdentities,
  readProcessIdentityFacts,
  readProcessStartTime,
  processStartTimesDiffer,
  signalPidsBestEffort,
  stopProcessAndConfirmExit,
  uniquePositivePids,
  waitForProcessExit,
} from './internal/host-process.ts';
export type {
  DarwinIdentity,
  DarwinIdentityObservation,
  DarwinIdentityObserver,
  GracefulStopSignal,
  HostEnvironmentSource,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  ListHostProcessesOptions,
  ProcessIdentityReadRefusalObserver,
  ProcessIdentityReadUnavailable,
  ProcessIdentityVerdict,
  ProcessStopBudget,
  ProcessStopIdentity,
  ProcessStopTarget,
} from './internal/host-process-types.ts';
export {
  hostNodeExecutablePath,
  hostNodeVersion,
  hostPlatform,
  hostProcessId,
  PROCESS_IDENTITY_READ_REASONS,
  signalProcessGroupBestEffort,
  writeHostStderr,
} from './internal/exec.ts';
export {
  reapOwnedProcessRecordsAtStartup,
  type OwnedProcessReapSummary,
} from './internal/owned-process-reaper.ts';
export {
  createOwnedProcessRecordStore,
  type OwnedProcessRecordStore,
  readOwnedProcessRecordFile,
} from './internal/owned-process-record.ts';
export {
  classifyOwnerLiveness,
  classifyOwnerLivenessAsync,
  classifyOwnerLivenessFromObservation,
  isProcessPid,
  type OwnerIdentity,
  ownerIdentityDiffers,
  ownerIdentityMatches,
  type OwnerLiveness,
  readCurrentOwnerIdentity,
  readCurrentOwnerIdentityAsync,
  readCurrentOwnerIdentityEvidence,
  readProcessIdentityUnavailable,
} from './internal/owner-identity.ts';

/** Observes actual executable paths. Missing entries are unknown, not proof of exit. */
export async function readProcessExecutablePaths(
  pids: Iterable<number>,
  host: HostEnvironment,
  timeoutMs?: number,
): Promise<ReadonlyMap<number, string>> {
  const observer = await import('./internal/process-executable-path.ts');
  return await observer.readProcessExecutablePaths(pids, host, timeoutMs);
}

// The Darwin reader is loaded lazily: the process table answers every read until the module
// loads, and the module registers its answers into the read layer as it loads.
let darwinReader: typeof import('./internal/darwin-identity.ts') | undefined;
let darwinReaderLoading: Promise<void> | undefined;

function loadDarwinReader(): Promise<void> {
  darwinReaderLoading ??= import('./internal/darwin-identity.ts').then((module) => {
    darwinReader = module;
  });
  return darwinReaderLoading;
}

export async function runWithDarwinIdentityScope<T>(task: () => Promise<T>): Promise<T> {
  await loadDarwinReader();
  return darwinReader?.runWithDarwinIdentityScope(task) ?? task();
}

export async function bindDarwinIdentityObserver(
  observer: DarwinIdentityObserver | undefined,
): Promise<void> {
  await loadDarwinReader();
  darwinReader?.bindDarwinIdentityObserver(observer);
}

export async function bindDaemonIdentityObserver(
  observer: DarwinIdentityObserver | undefined,
): Promise<void> {
  await loadDarwinReader();
  darwinReader?.bindDaemonIdentityObserver(observer);
}
