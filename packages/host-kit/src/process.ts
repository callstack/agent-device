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
let darwinIdentity: Promise<typeof import('./internal/darwin-identity.ts')> | undefined;

function loadDarwinIdentity(): Promise<typeof import('./internal/darwin-identity.ts')> {
  return (darwinIdentity ??= import('./internal/darwin-identity.ts'));
}

export async function runWithDarwinIdentityScope<T>(task: () => Promise<T>): Promise<T> {
  return await (await loadDarwinIdentity()).runWithDarwinIdentityScope(task);
}

export async function bindDarwinIdentityObserver(
  observer: DarwinIdentityObserver | undefined,
): Promise<void> {
  (await loadDarwinIdentity()).bindDarwinIdentityObserver(observer);
}

export async function bindDaemonIdentityObserver(
  observer: DarwinIdentityObserver | undefined,
): Promise<void> {
  (await loadDarwinIdentity()).bindDaemonIdentityObserver(observer);
}
