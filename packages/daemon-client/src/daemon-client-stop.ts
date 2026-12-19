import type { DaemonIdentity } from '@agent-device/contracts/client';
import { readDaemonShutdownReport } from '@agent-device/daemon-contracts/daemon-shutdown-report';
import {
  judgeRegisteredOwnership,
  observedDaemonIdentityOfRegistration,
  readableStartTime,
  readRegisteredDaemonOwnership,
  type DaemonStopIdentity,
  type RegisteredDaemonOwnership,
} from '@agent-device/daemon-contracts/daemon-registration';
import type { DaemonRetirementResult } from '@agent-device/daemon-contracts/daemon-registration-owner';
import type { DaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  daemonNotRunningStopResult,
  stopDaemon,
  mergeDaemonShutdownReport,
  ownerRefusal,
  type DaemonStopResult,
} from '@agent-device/daemon-contracts/daemon-stop';
import {
  describeProcessIdentityReadUnavailable,
  isProcessIdentityReadRefusal,
  readProcessIdentityReadAvailability,
  type OwnerIdentity,
} from '@agent-device/host-kit/process';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { daemonRecordUnreadableError } from './daemon-lifecycle-errors.ts';
import type { DaemonLifecycleTarget } from './daemon-client-lifecycle-request.ts';

// Why a stop refuses before it signals anything.
const DAEMON_STOP_REFUSAL_REASONS = {
  // The record does not prove the process is a daemon of its own, so its process tree may be someone else's work.
  cleanNotDetached: { reason: 'daemon-clean-not-detached' },
  // The registered daemon has the connection's pid, but no readable start time proves it is the same
  // lifetime or a successor, so nothing was signaled.
  identityUnproven: { reason: 'daemon-identity-unproven' },
  // The host refused the process-identity reads a stop needs to prove the registered daemon's
  // lifetime, so the stop signaled nothing; `details.identityUnavailable` names the refused read.
  identityReadRefused: { reason: 'daemon-identity-read-refused' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

// The retained termination reasons a stop reaches when it never got to name the process, either
// because no lifetime was recorded or because the host would not confirm the recorded one.
const LIFETIME_UNPROVEN_TERMINATION_REASONS: readonly string[] = [
  'missing-start-time',
  'identity-unverified',
];

export type RecordedDaemonStopOptions = Readonly<{
  /** Refuses up front unless the record proves a detached daemon, whose process tree a cleanup may walk. */
  clean?: boolean;
  /**
   * Stops only this daemon lifetime. A record naming another lifetime, or none, is left alone and
   * reported as `not-running` with a warning.
   */
  expected?: DaemonIdentity;
}>;

/**
 * The one stop of a recorded daemon, shared by `daemon stop` and the SDK. `record` is the one read
 * that routes it: the identity judgment, the clean refusal and the retirement all judge that read.
 */
export async function stopRecordedDaemon(
  record: DaemonStopIdentity,
  target: DaemonLifecycleTarget,
  options: RecordedDaemonStopOptions = {},
): Promise<DaemonStopResult> {
  const expected = options.expected ? expectedLifetime(options.expected) : undefined;
  const gone = expected && judgeExpectedLifetime(record, expected, target.paths, options.expected!);
  if (gone) return gone;
  if (options.clean && record.ownership !== 'absent' && record.ownership !== 'detached') {
    throw daemonCleanRefusedForUnprovenOwner(target.paths, record);
  }
  if (record.ownership === 'unreadable') throw daemonRecordUnreadableError(target.paths);
  let stopped: DaemonStopResult;
  try {
    stopped = await stopDaemon({
      paths: target.paths,
      observed: observedDaemonIdentityOfRegistration(record),
    });
  } catch (error) {
    const successor = expected && confirmedSuccessor(error, expected, target.paths);
    if (!successor) throw await discloseIdentityReadRefusal(error, target.paths);
    return successor;
  }
  return mergeDaemonShutdownReport(
    stopped,
    stopped.mode === 'graceful' ? readDaemonShutdownReport(target.paths.baseDir) : null,
  );
}

/**
 * Routes a connection-scoped stop on the record read: the not-running result when the expected
 * lifetime no longer owns it, nothing when it still does, and a refusal when neither is proven. An
 * unreadable record names no lifetime to compare, so the stop refuses it with its own reason.
 */
function judgeExpectedLifetime(
  record: DaemonStopIdentity,
  expected: OwnerIdentity,
  paths: DaemonPaths,
  connection: DaemonIdentity,
): DaemonStopResult | undefined {
  if (record.ownership === 'unreadable') return undefined;
  const judged: RegisteredDaemonOwnership =
    record.ownership === 'absent'
      ? { state: 'absent' }
      : judgeRegisteredOwnership(record.identity, expected);
  if (judged.state === 'absent' || judged.state === 'replaced') {
    return lifetimeGone(expected, paths, judged);
  }
  if (judged.state !== 'match') throw identityUnprovenError(paths, connection);
  return undefined;
}

function expectedLifetime(identity: DaemonIdentity): OwnerIdentity {
  return { pid: identity.pid, startTime: readableStartTime(identity.processStartTime) };
}

/**
 * The expected lifetime exited, and a successor holds the registration lock. A read-only observation
 * confirms the successor; anything less leaves the caller to raise the typed retirement failure.
 */
function confirmedSuccessor(
  error: unknown,
  expected: OwnerIdentity,
  paths: DaemonPaths,
): DaemonStopResult | undefined {
  if (!exitedButRetirementContended(error)) return undefined;
  const observed = readRegisteredDaemonOwnership(paths.infoPath, expected);
  if (observed.state !== 'absent' && observed.state !== 'replaced') return undefined;
  return lifetimeGone(expected, paths, observed);
}

function exitedButRetirementContended(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const retirement = error.details?.retirement as DaemonRetirementResult | undefined;
  return (
    retirement?.status === 'retained' &&
    (retirement.reason === 'lock-busy' || retirement.reason === 'registration-replaced') &&
    retirement.termination?.status === 'exited'
  );
}

/**
 * Answers a stop that never got to name the process with the refusal that kept it from naming it.
 * The stop still refused and still signaled nothing; only the named reason changes, from an
 * unconfirmable retirement to the host's refused identity read, so the caller stops hunting daemon
 * state or host load. A host that answers identity reads leaves the original error untouched, and
 * so does a stop refused for any other reason.
 */
async function discloseIdentityReadRefusal(error: unknown, paths: DaemonPaths): Promise<unknown> {
  if (!(error instanceof AppError)) return error;
  const terminationReason = error.details?.terminationReason;
  if (
    typeof terminationReason !== 'string' ||
    !LIFETIME_UNPROVEN_TERMINATION_REASONS.includes(terminationReason)
  )
    return error;
  // The record was written by another process, so the evidence this client gathers is its own
  // read of the same host: a refusal here is the host's policy, not a claim about the daemon.
  const availability = await readProcessIdentityReadAvailability(process.pid);
  if (availability.available) return error;
  const unavailable = availability.unavailable;
  if (!isProcessIdentityReadRefusal(unavailable)) return error;
  return new AppError(
    'COMMAND_FAILED',
    'The daemon was not stopped, and this host refuses the process-identity reads that would prove its lifetime: ' +
      describeProcessIdentityReadUnavailable(unavailable),
    {
      reason: DAEMON_STOP_REFUSAL_REASONS.identityReadRefused.reason,
      stateDir: paths.baseDir,
      pid: error.details?.pid,
      ...(error.details?.processStartTime !== undefined
        ? { processStartTime: error.details.processStartTime }
        : {}),
      terminationReason: error.details?.terminationReason,
      identityUnavailable: unavailable,
      // The retirement verdict and its evidence travel on, so nothing is lost by the new reason.
      retirement: error.details?.retirement,
      hint:
        'Nothing was signaled, and retrying here cannot prove the lifetime. Run agent-device ' +
        'outside the sandbox that refuses process-table reads, or stop the daemon by its own means.',
    },
  );
}

/**
 * The expected lifetime no longer owns the record. This call proves nothing about what it released,
 * so cleanup and provider releases are reported as unknown.
 */
function lifetimeGone(
  expected: OwnerIdentity,
  paths: DaemonPaths,
  judged: Extract<RegisteredDaemonOwnership, { state: 'absent' | 'replaced' }>,
): DaemonStopResult {
  const now =
    judged.state === 'absent'
      ? 'No daemon is registered there now.'
      : `The daemon registered there now (pid ${judged.identity.pid}) was left alone.`;
  return {
    ...daemonNotRunningStopResult(),
    cleanupConfidence: 'unknown',
    providerReleases: { status: 'unknown', released: [], pending: null },
    warnings: [
      `The daemon this connection named (pid ${expected.pid}) is not the one registered for ${paths.baseDir}. ${now}`,
    ],
  };
}

function identityUnprovenError(paths: DaemonPaths, expected: DaemonIdentity): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The registered daemon cannot be proven to be the one this connection named, so nothing was stopped.',
    {
      reason: DAEMON_STOP_REFUSAL_REASONS.identityUnproven.reason,
      stateDir: paths.baseDir,
      daemon: expected,
      hint: `Inspect it with agent-device daemon status --state-dir ${shellQuoteIfNeeded(paths.baseDir)}, then stop it there if it is yours.`,
    },
  );
}

/** Refuses process-tree cleanup unless the record proves detached ownership. */
function daemonCleanRefusedForUnprovenOwner(
  paths: DaemonPaths,
  record: DaemonStopIdentity,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'This daemon record does not prove the process is a daemon of its own, so its retained-runner cleanup cannot be run from here.',
    {
      reason: DAEMON_STOP_REFUSAL_REASONS.cleanNotDetached.reason,
      stateDir: paths.baseDir,
      ownership: record.ownership,
      hint: daemonCleanRefusalHint(paths, record),
    },
  );
}

/**
 * Directs host-owned and unrecognized records to their owner's remedy. Only a registration whose
 * host has provably exited can be retired by a plain stop. Unreadable records need repair first.
 */
function daemonCleanRefusalHint(paths: DaemonPaths, record: DaemonStopIdentity): string {
  if (record.ownership === 'unreadable') {
    return `Nothing was signaled. Check what owns that process, then repair the record: stop it by its own means and remove ${shellQuoteIfNeeded(`${paths.baseDir}/daemon.json`)} so a daemon can register again.`;
  }
  return ownerRefusal(
    record.ownership === 'embedded' ? 'embedded-owner' : 'owner-unproven',
    record.identity?.pid,
  ).hint;
}
