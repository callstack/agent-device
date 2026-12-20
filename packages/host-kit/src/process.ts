import type { HostEnvironment } from '@agent-device/kernel/source-value';

export {
  type HostEnvironmentSource,
  type ConfirmedProcessStop,
  confirmedProcessStopDetails,
  type ConfirmedProcessStopDetails,
  describeUnconfirmedProcessStop,
  expandProcessTree,
  type GracefulStopSignal,
  hostNodeExecutablePath,
  hostNodeVersion,
  hostPlatform,
  hostProcessId,
  type HostProcessIdentityFacts,
  type HostProcessIdentityObservation,
  type HostProcessInfo,
  type ProcessIdentityReadFailure,
  type ProcessIdentityReadFailureObserver,
  isProcessAlive,
  isProcessGroupAlive,
  isProcessZombie,
  judgeProcessIdentity,
  listHostProcesses,
  listHostProcessIdentities,
  PROCESS_STOP_REASONS,
  type ProcessIdentityVerdict,
  type ProcessStopReason,
  type ProcessStopBudget,
  type ProcessStopIdentity,
  type ProcessStopTarget,
  readConfirmedProcessStopDetails,
  readHostCpuArch,
  readHostCpuArchSync,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessIdentities,
  readProcessIdentityFacts,
  readProcessStartTime,
  readDarwinIdentity,
  bindDarwinIdentityObserver,
  bindDaemonIdentityObserver,
  runWithDarwinIdentityScope,
  type DarwinIdentity,
  type DarwinIdentityObservation,
  type DarwinIdentityObserver,
  processStartTimesDiffer,
  signalPidsBestEffort,
  stopProcessAndConfirmExit,
  uniquePositivePids,
  waitForProcessExit,
  writeHostStderr,
} from './internal/host-process.ts';
export { signalProcessGroupBestEffort } from './internal/exec.ts';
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
  classifyProcessIdentityReadFailure,
  isProcessIdentityReadRefusal,
  isProcessPid,
  type OwnerIdentity,
  ownerIdentityDiffers,
  ownerIdentityMatches,
  type OwnerLiveness,
  PROCESS_IDENTITY_READ_REASONS,
  type ProcessIdentityReadUnavailable,
  readCurrentOwnerIdentity,
  readCurrentOwnerIdentityAsync,
  readCurrentOwnerIdentityEvidence,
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
