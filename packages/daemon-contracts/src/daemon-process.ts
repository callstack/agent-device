import {
  isProcessAlive,
  processStartTimesDiffer,
  isProcessPid,
  readHostProcessIdentityObservations,
  readProcessCommand,
  type OwnerIdentity,
} from '@agent-device/host-kit/process';
import { sleep } from '@agent-device/host-kit/retry';

const DAEMON_COMMAND_PATTERNS = [
  /\/dist\/src\/daemon\.js($|[\s"'])/,
  /\/dist\/src\/internal\/daemon\.js($|[\s"'])/,
  /\/src\/daemon\.ts($|[\s"'])/,
];

/**
 * Identity is the daemon entry path, never the checkout's directory name: a
 * git worktree is named after its branch, so a `agent-device` substring gate
 * classified every worktree daemon as "not ours" (#1545). The pid always
 * comes from our own daemon.json/daemon.lock alongside the processStartTime
 * recorded with it. Missing identity must fail closed so a stale PID cannot
 * be authorized by the path match alone.
 */
export function isAgentDeviceDaemonCommand(command: string): boolean {
  const normalized = command.toLowerCase().replaceAll('\\', '/');
  return DAEMON_COMMAND_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isAgentDeviceDaemonProcess(
  pid: number,
  expectedStartTime: string | undefined,
): boolean {
  if (!expectedStartTime) return false;
  if (!isProcessAlive(pid)) return false;
  const command = readProcessCommand(pid, expectedStartTime);
  if (!command) return false;
  return isAgentDeviceDaemonCommand(command);
}

function trySignalProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || code === 'EPERM') return false;
    throw error;
  }
}

/** A daemon pinned to one process lifetime, never a bare pid. */
export type DaemonProcessIdentity = Readonly<{
  pid: number;
  startTime: string;
}>;

export type DaemonExitWait = {
  /** The process terminated, or the host handed its pid to a different process. */
  exited: boolean;
  elapsedMs: number;
};

const DAEMON_EXIT_EARLY_PROBE_MS = 10;
const DAEMON_EXIT_POLL_MS = 100;

/**
 * How long a daemon that was asked to leave may take before anything forces it. A closing daemon
 * stops listening first and removes its registration last, so until it exits it looks unreachable.
 * This covers its own bounded teardown: about 23 s of fixed steps plus the largest session budget
 * (46 s, a web session that also records).
 * The unbudgeted steps are not measured. The wait ends as soon as the process exits.
 */
export const DAEMON_TEARDOWN_GRACE_MS = 75_000;

/**
 * Confirms termination from a released pid, a verified zombie, or a different
 * readable process lifetime. An unreadable process observation is not proof.
 */
export async function waitForDaemonExit(
  identity: DaemonProcessIdentity,
  options: { timeoutMs: number; pollMs?: number },
): Promise<DaemonExitWait> {
  if (!isProcessPid(identity.pid)) return { exited: false, elapsedMs: 0 };
  const startedAt = Date.now();
  const deadline = startedAt + options.timeoutMs;
  const pollMs = options.pollMs ?? DAEMON_EXIT_POLL_MS;
  const hasExited = (): boolean => {
    if (!isProcessAlive(identity.pid)) return true;
    const observed = readHostProcessIdentityObservations([identity.pid]).get(identity.pid);
    return (
      Boolean(
        observed?.state.startsWith('Z') ||
        processStartTimesDiffer(observed?.startTime, identity.startTime),
      ) || !isProcessAlive(identity.pid)
    );
  };
  let exited = hasExited();
  if (
    !exited &&
    options.pollMs === undefined &&
    deadline - Date.now() > DAEMON_EXIT_EARLY_PROBE_MS
  ) {
    await sleep(DAEMON_EXIT_EARLY_PROBE_MS);
    exited = !isProcessAlive(identity.pid);
  }
  while (!exited && Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    exited = hasExited();
  }
  return { exited, elapsedMs: Date.now() - startedAt };
}

export type DaemonTerminationResult =
  /** A released bare PID, without lifetime proof or metadata cleanup authority. */
  | Readonly<{ status: 'not-running' }>
  | Readonly<{
      status: 'exited';
      identity: DaemonProcessIdentity;
      mode: 'already-exited' | 'graceful' | 'forced';
    }>
  | Readonly<{
      status: 'retained';
      reason:
        | 'missing-start-time'
        | 'identity-unverified'
        /**
         * A host owns this runtime and ends it. Callers that judge a registration answer this instead of
         * calling {@link stopDaemonProcess} at all (`stopAndRetireDaemon`); this function signals
         * whatever verified identity it is handed and never decides ownership itself.
         */
        | 'embedded-owner'
        /**
         * The record states an owner this build cannot read, so nothing proves this pid is a daemon of
         * its own, and signalling it is refused. The other half of the same rule as `embedded-owner`.
         */
        | 'owner-unproven'
        | 'signal-failed'
        | 'exit-timeout';
      signal?: NodeJS.Signals;
    }>;

/** Signals a process only while it is provably the observed daemon lifetime. */
function signalVerifiedDaemon(
  { pid, startTime }: Readonly<OwnerIdentity>,
  signal: 'SIGTERM' | 'SIGKILL',
): 'signaled' | 'signal-failed' | 'identity-unverified' {
  if (!isAgentDeviceDaemonProcess(pid, startTime ?? undefined)) return 'identity-unverified';
  return trySignalProcess(pid, signal) ? 'signaled' : 'signal-failed';
}

/** Asks one observed daemon lifetime to leave and does not wait for it. */
export async function requestDaemonExit(
  identity: DaemonProcessIdentity,
): Promise<'requested' | 'not-running' | 'unverified'> {
  if ((await waitForDaemonExit(identity, { timeoutMs: 0 })).exited) return 'not-running';
  return signalVerifiedDaemon(identity, 'SIGTERM') === 'signaled' ? 'requested' : 'unverified';
}

/** Stops one observed daemon lifetime and waits for its exit. */
export async function stopDaemonProcess(
  observed: Readonly<OwnerIdentity>,
  options: {
    mode: 'graceful' | 'force';
    termTimeoutMs: number;
    killTimeoutMs: number;
  },
): Promise<DaemonTerminationResult> {
  if (!isProcessPid(observed.pid)) return { status: 'retained', reason: 'identity-unverified' };
  if (!observed.startTime?.trim()) {
    if (!isProcessAlive(observed.pid)) return { status: 'not-running' };
    return { status: 'retained', reason: 'missing-start-time' };
  }
  const identity: DaemonProcessIdentity = { pid: observed.pid, startTime: observed.startTime };
  if ((await waitForDaemonExit(identity, { timeoutMs: 0 })).exited) {
    return { status: 'exited', identity, mode: 'already-exited' };
  }
  let previousExitMode: 'graceful' | 'forced' | undefined;
  if (options.mode === 'graceful') {
    const result = await signalAndWaitForDaemonExit(identity, {
      signal: 'SIGTERM',
      timeoutMs: options.termTimeoutMs,
    });
    if (result.status !== 'survived') return result;
    previousExitMode = signalExitMode('SIGTERM');
  }
  const result = await signalAndWaitForDaemonExit(identity, {
    signal: 'SIGKILL',
    timeoutMs: options.killTimeoutMs,
    previousExitMode,
  });
  return result.status === 'survived' ? { status: 'retained', reason: 'exit-timeout' } : result;
}

function signalExitMode(signal: 'SIGTERM' | 'SIGKILL'): 'graceful' | 'forced' {
  // Win32 TerminateProcess handles cross-process SIGTERM immediately without invoking Node handlers.
  return signal === 'SIGTERM' && process.platform !== 'win32' ? 'graceful' : 'forced';
}

async function signalAndWaitForDaemonExit(
  identity: DaemonProcessIdentity,
  options: {
    signal: 'SIGTERM' | 'SIGKILL';
    timeoutMs: number;
    previousExitMode?: 'graceful' | 'forced';
  },
): Promise<DaemonTerminationResult | Readonly<{ status: 'survived' }>> {
  const sent = signalVerifiedDaemon(identity, options.signal);
  const mode =
    sent === 'signaled'
      ? signalExitMode(options.signal)
      : (options.previousExitMode ?? 'already-exited');
  const wait = await waitForDaemonExit(identity, {
    timeoutMs: mode === 'already-exited' ? 0 : options.timeoutMs,
  });
  if (wait.exited) return { status: 'exited', identity, mode };
  if (sent === 'signaled') return { status: 'survived' };
  return { status: 'retained', signal: options.signal, reason: sent };
}
