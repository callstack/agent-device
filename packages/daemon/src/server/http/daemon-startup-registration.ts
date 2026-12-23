import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { inspectProcessLock, type ProcessLockAttempt } from '@agent-device/host-kit/file';
import {
  DAEMON_STARTUP_EXIT_CODES,
  tryAcquireDaemonRegistration,
  type DaemonRegistrationOwner,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import { processLockHoldsDaemonIdentity } from '@agent-device/daemon-contracts/daemon-registration';
import {
  reclaimGuardRecoveryHint,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import type { DaemonStartupProgress } from '@agent-device/daemon-contracts/daemon-startup-phases';
import type { StartupRollback } from './server-shutdown.ts';
import { finishDaemonRegistration } from './daemon-startup-diagnostics.ts';

const DAEMON_REGISTRATION_REASONS = {
  // Another daemon holds this state directory, or its registration could not be proven free, so
  // this daemon did not start; `details.status` says which.
  refused: { reason: 'daemon_registration_refused' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

export function daemonRegistrationRefusalHint(details: AppError['details']): string | undefined {
  return details?.reason === DAEMON_REGISTRATION_REASONS.refused.reason &&
    details.status === 'busy' &&
    typeof details.hint === 'string'
    ? details.hint
    : undefined;
}

export async function acquireDaemonStartupRegistration(options: {
  paths: DaemonPaths;
  rollback: StartupRollback;
  progress?: DaemonStartupProgress;
  requireProcessIdentity: boolean;
}): Promise<DaemonRegistrationOwner> {
  const { paths, rollback, progress, requireProcessIdentity } = options;
  const acquisition = await tryAcquireDaemonRegistration(paths);
  if (acquisition.status !== 'acquired') {
    const guardHint = guardRefusalHint(acquisition, paths);
    if (guardHint) progress?.report('guard-refused');
    throw registrationRefused(acquisition.status, guardHint);
  }
  const registration = acquisition.owner;
  rollback.onRollback(async () => {
    await finishDaemonRegistration({
      registration,
      infoPath: paths.infoPath,
      logPath: paths.logPath,
      close: { retainRegistration: false },
    });
  });
  if (
    requireProcessIdentity &&
    !processLockHoldsDaemonIdentity(inspectProcessLock(paths.lockPath), readCurrentOwnerIdentity())
  )
    throw registrationRefused('unproven');
  progress?.report('lock-acquired');
  return registration;
}

/**
 * Judged on the inspection the refused attempt carries. A later read can meet another owner's release
 * and take its guard for a standing one.
 */
function guardRefusalHint(
  attempt: Exclude<ProcessLockAttempt, { status: 'acquired' }>,
  { baseDir }: DaemonPaths,
): string | undefined {
  return attempt.status === 'busy' && attempt.inspection.state === 'publishing'
    ? reclaimGuardRecoveryHint(baseDir)
    : undefined;
}

function registrationRefused(
  status: keyof typeof DAEMON_STARTUP_EXIT_CODES,
  hint?: string,
): AppError {
  return new AppError('COMMAND_FAILED', `Daemon registration ${status}.`, {
    reason: DAEMON_REGISTRATION_REASONS.refused.reason,
    status,
    exitCode: DAEMON_STARTUP_EXIT_CODES[status],
    ...(hint ? { hint } : {}),
  });
}
