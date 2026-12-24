import type { ExecOptions, ExecResult } from './exec.ts';
import type { EnvMap } from '@agent-device/kernel/source-value';

/**
 * What the host says about a process, what one process-table read needs, and what a stop is told
 * and concludes. Types only:
 * `host-process.ts` imports them and re-exports all but `ConfirmedProcessStopDetails`, `StopSignal` and
 * `WindowsProcessRow`. Nothing imports this
 * module at runtime, so it adds no module to any import closure.
 */
export type HostProcessInfo = {
  pid: number;
  ppid?: number;
  command: string;
};

export type HostProcessIdentityObservation = Readonly<{
  state: string;
  startTime: string;
}>;

/**
 * What the host says about one pid when a caller is about to signal it. Each field is `null`
 * when the host did not answer, which is unknown evidence rather than absence: only a `ps`
 * that names a different process proves the pid changed hands. `zombie` is `null` together
 * with an unreadable process state, since a zombie passes `kill(pid, 0)` and still reports
 * its original start time, so nothing else exposes that it already terminated.
 */
export type HostProcessIdentityFacts = Readonly<{
  startTime: string | null;
  command: string | null;
  zombie: boolean | null;
}>;

/**
 * One identity read's budget and its Windows cancellation: the signal ends the CIM query early
 * and the read reports unanswered identity, the same answer a host that never replies gives, so
 * unknown evidence rather than absence. POSIX `ps` reads never observe the signal; they are
 * bounded by their timeout alone. A bare number stays the timeout everywhere.
 */
export type ReadProcessIdentityOptions = Readonly<{
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

/** Either shape the identity reads accept. */
export type IdentityReadRequest = number | ReadProcessIdentityOptions | undefined;

export type HostProcessRunCommand = (
  cmd: string,
  args: string[],
  options: ExecOptions,
) => Promise<ExecResult>;

/** The process-shaped object an entry point captures: Node's `process` satisfies it. */
export type HostEnvironmentSource = Readonly<{
  env: EnvMap;
  cwd(): string;
}>;

export type ListHostProcessesOptions = {
  signal?: AbortSignal;
  timeoutMs: number;
  runCommand?: HostProcessRunCommand;
};

/** The signal a stop opens with, before it escalates to SIGKILL. */
export type GracefulStopSignal = 'SIGTERM' | 'SIGINT';

/**
 * The process to stop, and what the caller recorded about it. A stop signals only a process it can
 * name: an `identity` that claims nothing is unverifiable, and so is one whose claims the host will
 * not confirm.
 */
export type ProcessStopTarget = Readonly<{
  pid: number;
  identity: ProcessStopIdentity;
}>;

export type ProcessStopIdentity = Readonly<{
  /** The start time recorded for this pid; a differing one proves the pid changed hands. */
  startTime?: string;
  /** Whether `command` names the process this stop is meant for. */
  matches?: (command: string) => boolean;
}>;

/**
 * How long each signal stage may wait for the exit. `termTimeoutMs` is the grace the opening
 * signal gets, SIGTERM unless `gracefulSignal` names SIGINT for a process that finalizes its output
 * on an interrupt; `killTimeoutMs` is how long SIGKILL may take to be confirmed.
 */
export type ProcessStopBudget = Readonly<{
  termTimeoutMs: number;
  killTimeoutMs: number;
  gracefulSignal?: GracefulStopSignal;
}>;

/**
 * What the host's facts say about the process a caller recorded. One rule answers every identity
 * question before a signal:
 *
 * - `exited`: the host shows the pid as a zombie, so the recorded process already terminated.
 * - `reassigned`: a readable start time contradicts the record, or, when no start time was
 *   recorded, a readable command does: the pid now names a different process and the recorded one
 *   is gone.
 * - `ours`: every recorded claim was read and matches. One confirmed claim beside an unread one is
 *   not enough, because the start-time and command reads can fail independently.
 * - `unverified`: everything else. A claim the host did not answer, no claim at all, or a recorded
 *   start time beside a command that does not match (the same lifetime may have exec'd or rewritten
 *   its argv) is neither proof the recorded process is gone nor permission to signal.
 */
export type ProcessIdentityVerdict = 'ours' | 'exited' | 'reassigned' | 'unverified';

export type StopSignal = GracefulStopSignal | 'SIGKILL';

/**
 * The outcome of a stop that a caller may act on. A process tracked elsewhere (a state file, a
 * registration) may be forgotten only on `stopped`.
 *
 * - `stopped`: the host released the pid, or proved the pid now names a different process.
 *   `signal` is the last signal this stop attempted before that proof, and is absent when the recorded
 *   process was already gone before anything was signaled. `reassigned` says the proof was a pid
 *   that now names a different process: the recorded process is gone, but nobody watched it leave.
 * - `retained` + `signal-failed`: `signal` was refused by `errno` while the process was there.
 *   `EPERM` usually means another owner holds it, and later signals are refused by the same check.
 * - `retained` + `exit-timeout`: SIGKILL was accepted and the process outlived its budget.
 * - `retained` + `identity-unverified`: no recorded claim could be confirmed against a readable fact,
 *   so nothing proves which process a signal would reach.
 */
export type ConfirmedProcessStop =
  | Readonly<{ status: 'stopped'; signal?: StopSignal; reassigned?: true }>
  | Readonly<{
      status: 'retained';
      reason: 'signal-failed';
      signal: StopSignal;
      errno: string;
    }>
  | Readonly<{ status: 'retained'; reason: 'exit-timeout'; signal: 'SIGKILL' }>
  | Readonly<{ status: 'retained'; reason: 'identity-unverified' }>;

/** The verdict keys a retained stop publishes as error `details`, and nothing else. */
export type ConfirmedProcessStopDetails = Readonly<{
  reason: Extract<ConfirmedProcessStop, { status: 'retained' }>['reason'];
  signal?: StopSignal;
  errno?: string;
  pid: number;
}>;

export type WindowsProcessRow = Readonly<{
  pid: number;
  ppid?: number;
  startTime: string | null;
  command: string | null;
}>;
