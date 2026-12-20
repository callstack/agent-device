import type { HostEnvironment } from '@agent-device/kernel/source-value';

export {
  type HostEnvironmentSource,
  type ConfirmedProcessStop,
  confirmedProcessStopDetails,
  type ConfirmedProcessStopDetails,
  describeUnconfirmedProcessStop,
  expandProcessTree,
  type GracefulStopSignal,
  type HostProcessIdentityFacts,
  type HostProcessIdentityObservation,
  type HostProcessInfo,
  isProcessAlive,
  isProcessGroupAlive,
  isProcessZombie,
  judgeProcessIdentity,
  listHostProcesses,
  PROCESS_STOP_REASONS,
  type ProcessIdentityVerdict,
  type ProcessStopReason,
  type ProcessStopBudget,
  type ProcessStopIdentity,
  type ProcessStopTarget,
  readConfirmedProcessStopDetails,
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
export { readHostCpuArch, readHostCpuArchSync } from './internal/host-process-cpu-arch.ts';
export {
  bindDaemonIdentityObserver,
  bindDarwinIdentityObserver,
  listHostProcessIdentities,
  runWithDarwinIdentityScope,
} from './internal/darwin-identity.ts';
export type {
  DarwinIdentity,
  DarwinIdentityObservation,
  DarwinIdentityObserver,
  ProcessIdentityReadRefusalObserver,
  ProcessIdentityReadUnavailable,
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
