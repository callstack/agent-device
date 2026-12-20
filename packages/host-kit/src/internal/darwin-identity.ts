import { AsyncLocalStorage } from 'node:async_hooks';
import { PROCESS_IDENTITY_READ_REASONS } from './exec.ts';
import type {
  DarwinIdentity,
  DarwinIdentityObserver,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  ProcessIdentityReadRefusalObserver,
  ProcessIdentityReadUnavailable,
} from './host-process-types.ts';

/**
 * The Darwin identity reader hook: the plugin's birth token grammar, the scopes entries bind
 * into, and one native observation's translation into the read layer's answers. Unbound reads
 * answer from the process table.
 */

/** A `macos:` token's whole-second start and microsecond remainder — the sysctl birth, verbatim; the addon writes seconds as a signed int64 and never zero. */
const MACOS_START_TOKEN = /^macos:([1-9]\d{0,18}):(0|[1-9]\d{0,5})$/;

/** The source of a `macos:` start token, or nothing when the shape or the int64 bound refuses it. */
export function macosStartTimeTokenSource(value: string): 'macos' | undefined {
  const seconds = MACOS_START_TOKEN.exec(value)?.[1];
  return seconds !== undefined && BigInt(seconds) <= 9223372036854775807n ? 'macos' : undefined;
}

type DarwinIdentityScope = { observer: DarwinIdentityObserver | undefined };

const darwinIdentityContext = new AsyncLocalStorage<DarwinIdentityScope>();
let processDarwinIdentityObserver: DarwinIdentityObserver | undefined;

/** Establishes the invocation's identity scope: preparation binds the resolved observer after the plugin sync, and every identity read in the invocation answers from it. */
export function runWithDarwinIdentityScope<T>(task: () => Promise<T>): Promise<T> {
  const scope: DarwinIdentityScope = { observer: undefined };
  return darwinIdentityContext.run(scope, task);
}

/** Binds the resolved observer into the current invocation scope; outside one, nothing binds. */
export function bindDarwinIdentityObserver(observer: DarwinIdentityObserver | undefined): void {
  const scope = darwinIdentityContext.getStore();
  if (scope !== undefined) scope.observer = observer;
}

/** Binds the observer for the lifetime of the process that owns it: a daemon, an MCP server or an SDK client outlives any single invocation, and a CLI invocation scope shadows this binding. */
export function bindDaemonIdentityObserver(observer: DarwinIdentityObserver | undefined): void {
  processDarwinIdentityObserver = observer;
}

export function currentDarwinIdentityObserver(): DarwinIdentityObserver | undefined {
  // An existing scope is the answer even when its observer is explicitly empty: the process
  // binding never leaks into an invocation that chose to answer nothing.
  const scope = darwinIdentityContext.getStore();
  return scope === undefined ? processDarwinIdentityObserver : scope.observer;
}

const boundObserver = (): DarwinIdentityObserver | undefined =>
  process.platform === 'darwin' ? currentDarwinIdentityObserver() : undefined;

/** One identity observation: the bound reader's translation, or `undefined` when no reader is bound and the process table answers. */
function observedIdentityFrom(observer: DarwinIdentityObserver, pid: number): DarwinIdentity {
  try {
    const observed = observer.observe(pid);
    if (observed.status === 'found') {
      const startTime = `macos:${observed.birth}`;
      if (macosStartTimeTokenSource(startTime) === undefined) return { outcome: 'unanswered' };
      if (!DARWIN_PROCESS_STATE.test(observed.state)) return { outcome: 'unanswered' };
      // The command travels only when the reader answered it: one argv read, and a refused one
      // keeps its exact errno. Any other outcome — failed, gone, malformed, or a shape mismatch —
      // leaves the command unknown, never a stale string paired with this birth.
      const commandRead =
        observed.commandOutcome === 'read' && typeof observed.command === 'string';
      const commandRefusal =
        observed.commandOutcome === 'denied' ? darwinRefusal(observed.commandErrno) : undefined;
      return {
        outcome: 'observed',
        state: observed.state,
        startTime,
        command: commandRead ? observed.command : null,
        ...(commandRefusal ? { commandRefusal } : {}),
      };
    }
    if (observed.status === 'released') return { outcome: 'released' };
    // A refused read keeps its exact errno; failed, malformed and changed stay unknown evidence.
    if (observed.status === 'denied')
      return { outcome: 'unanswered', refusal: darwinRefusal(observed.errno) };
    return { outcome: 'unanswered' };
  } catch {
    // A reader that throws answers nothing: the read stays unknown evidence, never absence.
    return { outcome: 'unanswered' };
  }
}

const DARWIN_PROCESS_STATE = /^[RSTZ]$/;

function darwinRefusal(errno: string): ProcessIdentityReadUnavailable {
  return {
    reason: PROCESS_IDENTITY_READ_REASONS.denied,
    tool: 'darwin-process-identity',
    ...(errno !== '' ? { errno } : {}),
  };
}

/**
 * The bound reader's answer for one process-table field, or `undefined` when the process table
 * must answer: no reader bound, or the host is not Darwin. A refused read reports its typed
 * refusal at the read that lost the evidence, as the table read does.
 */
export function observedDarwinField(
  pid: number,
  field: 'lstart=' | 'command=' | 'state=',
  onRefusal?: ProcessIdentityReadRefusalObserver,
): string | null | undefined {
  const observer = boundObserver();
  if (observer === undefined) return undefined;
  const observed = observedIdentityFrom(observer, pid);
  if (observed.outcome === 'observed') {
    if (field === 'command=' && observed.commandRefusal !== undefined)
      onRefusal?.(observed.commandRefusal);
    if (field === 'lstart=') return observed.startTime;
    if (field === 'state=') return observed.state;
    return observed.command;
  }
  if (observed.outcome === 'released') return null;
  if (observed.refusal !== undefined) onRefusal?.(observed.refusal);
  return null;
}

/**
 * The bound reader's answer to a command read with an expected birth: ONE observation validates
 * the recorded birth and answers the command it carried, so an old birth can never pair with a
 * replacement process's command. `undefined` means no reader is bound and the process table
 * answers. A birth that does not match answers nothing, and a refused read reports its typed
 * refusal at the read that lost the evidence.
 */
export function observedDarwinCommand(
  pid: number,
  expectedStartTime: string | undefined,
  onRefusal?: ProcessIdentityReadRefusalObserver,
): string | null | undefined {
  const observer = boundObserver();
  if (observer === undefined) return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const observed = observedIdentityFrom(observer, pid);
  if (observed.outcome === 'observed') {
    if (expectedStartTime !== undefined && observed.startTime !== expectedStartTime) return null;
    if (observed.commandRefusal !== undefined) onRefusal?.(observed.commandRefusal);
    return observed.command;
  }
  if (observed.outcome === 'released') return null;
  if (observed.refusal !== undefined) onRefusal?.(observed.refusal);
  return null;
}

/**
 * The bound reader's answers for a batch, or `undefined` when the process table must answer.
 * The reader answers each pid from the kernel; an unanswered pid stays unknown, never absent.
 */
export function observedDarwinIdentityRows(
  pids: readonly number[],
): ReadonlyMap<number, HostProcessIdentityFacts> | undefined {
  const observer = boundObserver();
  if (observer === undefined) return undefined;
  const facts = new Map<number, HostProcessIdentityFacts>();
  for (const pid of pids) {
    const observed = observedIdentityFrom(observer, pid);
    if (observed.outcome !== 'observed') continue;
    facts.set(pid, {
      startTime: observed.startTime,
      command: observed.command,
      zombie: observed.state.startsWith('Z'),
    });
  }
  return facts;
}

/** The bound reader's state and birth for a snapshot, or `undefined` when the process table must answer. */
export function observedDarwinIdentityObservations(
  pids: readonly number[],
): ReadonlyMap<number, HostProcessIdentityObservation> | undefined {
  const observer = boundObserver();
  if (observer === undefined) return undefined;
  const observations = new Map<number, HostProcessIdentityObservation>();
  for (const pid of pids) {
    const observed = observedIdentityFrom(observer, pid);
    if (observed.outcome === 'observed')
      observations.set(pid, { state: observed.state, startTime: observed.startTime });
  }
  return observations;
}

/** The bounded pid/ppid listing for recording descendant discovery, from the installed plugin's one native read; `null` until one is registered. */
export const listHostProcessIdentities = (): readonly HostProcessInfo[] | null => {
  const observer = boundObserver();
  if (observer === undefined) return null;
  try {
    return observer.list().map(({ pid, ppid }) => ({ pid, ppid, command: '' }));
  } catch {
    return null;
  }
};
