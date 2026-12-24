import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  PROCESS_STOP_REASONS,
  type ProcessStopReason,
  uniquePositivePids,
} from './internal/host-process.ts';
import type {
  ConfirmedProcessStop,
  ConfirmedProcessStopDetails,
  HostProcessInfo,
} from './internal/host-process-types.ts';

export {
  type HostEnvironmentSource,
  type ConfirmedProcessStop,
  type GracefulStopSignal,
  hostNodeExecutablePath,
  hostNodeVersion,
  hostPlatform,
  hostProcessId,
  type HostProcessIdentityFacts,
  type HostProcessIdentityObservation,
  type HostProcessInfo,
  isProcessAlive,
  isProcessGroupAlive,
  isProcessTableRefused,
  isProcessZombie,
  judgeProcessIdentity,
  listHostProcesses,
  PROCESS_STOP_REASONS,
  type ProcessIdentityVerdict,
  type ProcessStopReason,
  type ProcessStopBudget,
  type ProcessStopIdentity,
  type ProcessStopTarget,
  readHostCpuArch,
  readHostCpuArchSync,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessIdentities,
  readProcessIdentityFacts,
  readProcessStartTime,
  posixStartTimeMs,
  runHostPs,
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
  assertProcessTableNotRefused,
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
} from './internal/owner-identity.ts';

export type { ConfirmedProcessStopDetails } from './internal/host-process-types.ts';

/**
 * Projects a retained verdict onto the keys a caller may publish. A caller adds its own artifact
 * paths beside these; a layer that forwards the verdict forwards only these, so an inner surface's
 * file paths and advice cannot ride along under an outer surface's message.
 */
export function confirmedProcessStopDetails(
  retained: Extract<ConfirmedProcessStop, { status: 'retained' }>,
  pid: number,
): ConfirmedProcessStopDetails {
  return {
    reason: retained.reason,
    signal: 'signal' in retained ? retained.signal : undefined,
    errno:
      retained.reason === PROCESS_STOP_REASONS.signalFailed.reason ? retained.errno : undefined,
    pid,
  };
}

/**
 * Names a pid the stop left alone. This is the one verdict that must not say the process is still
 * running: the host refused to describe it, so nothing was ever signaled to it.
 */
export function describeUnconfirmedProcessStop(pid: number, claimedAs: string): string {
  return `pid ${pid} could not be confirmed as ${claimedAs}, so no signal was sent to it`;
}

/**
 * Whether `reason` names a retained stop verdict. Forwarding gates on this rather than on error text,
 * so an unrelated failure's details cannot be forwarded as one.
 */
function isConfirmedProcessStopReason(value: unknown): value is ProcessStopReason {
  return (
    value === PROCESS_STOP_REASONS.signalFailed.reason ||
    value === PROCESS_STOP_REASONS.exitTimeout.reason ||
    value === PROCESS_STOP_REASONS.identityUnverified.reason
  );
}

/**
 * The verdict a nested layer published, or nothing when the error carries no stop verdict. A wrapper
 * that flattens the inner message keeps the verdict in `details` and drops the inner surface's file
 * paths and advice, which describe a file the caller of the wrapper was not asked about.
 */
export function readConfirmedProcessStopDetails(
  details: Record<string, unknown> | undefined,
): ConfirmedProcessStopDetails | undefined {
  const reason = details?.reason;
  const pid = details?.pid;
  if (!isConfirmedProcessStopReason(reason) || typeof pid !== 'number') return undefined;
  const signal = details?.signal;
  const errno = details?.errno;
  return {
    reason,
    signal:
      signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL' ? signal : undefined,
    errno:
      reason === PROCESS_STOP_REASONS.signalFailed.reason && typeof errno === 'string'
        ? errno
        : undefined,
    pid,
  };
}

export function expandProcessTree(
  rootPids: readonly number[],
  processes: readonly HostProcessInfo[],
): HostProcessInfo[] {
  const selected = new Set(uniquePositivePids(rootPids));
  let changed = true;
  while (changed) {
    changed = false;
    for (const processInfo of processes) {
      if (processInfo.ppid === undefined || !selected.has(processInfo.ppid)) continue;
      if (selected.has(processInfo.pid)) continue;
      selected.add(processInfo.pid);
      changed = true;
    }
  }
  return processes.filter((processInfo) => selected.has(processInfo.pid));
}

/** Observes actual executable paths. Missing entries are unknown, not proof of exit. */
export async function readProcessExecutablePaths(
  pids: Iterable<number>,
  host: HostEnvironment,
  timeoutMs?: number,
): Promise<ReadonlyMap<number, string>> {
  const observer = await import('./internal/process-executable-path.ts');
  return await observer.readProcessExecutablePaths(pids, host, timeoutMs);
}
