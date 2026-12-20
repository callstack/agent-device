import type {
  ExecOptions,
  ExecResult,
  ProcessIdentityReadUnavailable,
  ProcessIdentityReadUnavailableReason,
} from './exec.ts';
import type { EnvMap } from '@agent-device/kernel/source-value';

/**
 * What the host says about a process, what one process-table read needs, and what a stop is told
 * and concludes. Types only: `host-process.ts` imports them, and the package facade re-exports
 * the read vocabulary from here. Nothing imports this module at runtime, so it adds no module to
 * any import closure.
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

export type { ProcessIdentityReadUnavailable, ProcessIdentityReadUnavailableReason };

/** Captures the refusal of a read the host refused, at the read that lost the evidence. */
export type ProcessIdentityReadRefusalObserver = (refusal: ProcessIdentityReadUnavailable) => void;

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

/** What one signal stage proved, within the budget that stage was given. */
export type SignalStageProof =
  | Readonly<{ proof: 'exited' | 'reassigned' | 'unverified' | 'survived' }>
  | Readonly<{ proof: 'refused'; errno: string }>;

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

export type WindowsProcessRow = Readonly<{
  pid: number;
  ppid?: number;
  startTime: string | null;
  command: string | null;
}>;

/** What the installed plugin's one native read answers for one pid: the exact errno of a refusal, the documented state, the sysctl birth as `sec:usec`, and the argv read's own outcome. */
export type DarwinIdentityObservation = Readonly<{
  status: string;
  errno: string;
  state: string;
  birth: string;
  command: string | null;
  commandOutcome: string;
  commandErrno: string;
}>;

/** The reader the darwin-identity plugin registers: one kernel observation per pid, and the bounded listing. */
export type DarwinIdentityObserver = Readonly<{
  observe(pid: number): DarwinIdentityObservation;
  list(): ReadonlyArray<{ pid: number; ppid: number }>;
}>;

/**
 * The answer bundle the lazily loaded darwin reader registers into the read layer when it loads.
 * While the slot is empty the process table answers every read; the bundle is what a bound reader
 * answers through.
 */
export type DarwinIdentityReader = Readonly<{
  observedDarwinField: (
    pid: number,
    field: 'lstart=' | 'command=' | 'state=',
    onRefusal?: ProcessIdentityReadRefusalObserver,
    expectedStartTime?: string,
  ) => string | null | undefined;
  observedDarwinIdentityRows: (
    pids: readonly number[],
  ) => ReadonlyMap<number, HostProcessIdentityFacts> | undefined;
  observedDarwinIdentityObservations: (
    pids: readonly number[],
  ) => ReadonlyMap<number, HostProcessIdentityObservation> | undefined;
  listHostProcessIdentities: () => readonly HostProcessInfo[] | null;
  currentDarwinIdentityObserver: () => DarwinIdentityObserver | undefined;
}>;

/** One identity observation as the read layer answers it: the bound reader's translation, carrying the typed refusal a refused read names. */
export type DarwinIdentity =
  | Readonly<{
      outcome: 'observed';
      state: string;
      startTime: string;
      command: string | null;
      commandRefusal?: ProcessIdentityReadUnavailable;
    }>
  | Readonly<{ outcome: 'released' }>
  | Readonly<{ outcome: 'unanswered'; refusal?: ProcessIdentityReadUnavailable }>;
