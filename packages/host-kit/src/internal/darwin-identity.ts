import { AsyncLocalStorage } from 'node:async_hooks';
import { PROCESS_IDENTITY_READ_REASONS } from './exec.ts';
import { macosStartTimeTokenSource, setDarwinIdentityReader } from './host-process.ts';
import type {
  DarwinIdentity,
  DarwinIdentityObservation,
  DarwinIdentityObserver,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  ProcessIdentityReadRefusalObserver,
  ProcessIdentityReadUnavailable,
} from './host-process-types.ts';

/**
 * The Darwin identity reader hook: the scopes entries bind into, and one native observation's
 * translation into the read layer's answers. Unbound reads answer from the process table.
 */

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
  // An existing scope answers even when its observer is explicitly empty: the process binding never leaks into it.
  const scope = darwinIdentityContext.getStore();
  return scope === undefined ? processDarwinIdentityObserver : scope.observer;
}

const boundObserver = (): DarwinIdentityObserver | undefined =>
  process.platform === 'darwin' ? currentDarwinIdentityObserver() : undefined;

/** One identity observation: the bound reader's translation, or `undefined` when no reader is bound and the process table answers. */
function observedIdentityFrom(observer: DarwinIdentityObserver, pid: number): DarwinIdentity {
  // A pid the read layer would not ask the process table about never reaches the native read.
  if (!Number.isInteger(pid) || pid <= 0) return { outcome: 'unanswered' };
  try {
    const observed = observer.observe(pid);
    if (observed.status === 'found') return observedFoundIdentity(observed);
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

/**
 * The found observation's validation and projection: the strict birth and state checks, then the
 * command the reader answered. Every refused check answers unknown evidence, never a widened
 * proof.
 */
function observedFoundIdentity(observed: DarwinIdentityObservation): DarwinIdentity {
  // The token grammar and the state set read strings: a non-string birth or state proves nothing.
  if (typeof observed.birth !== 'string') return { outcome: 'unanswered' };
  const startTime = `macos:${observed.birth}`;
  if (macosStartTimeTokenSource(startTime) === undefined) return { outcome: 'unanswered' };
  if (typeof observed.state !== 'string' || !DARWIN_PROCESS_STATE.test(observed.state))
    return { outcome: 'unanswered' };
  // The command travels only when the reader answered it; every other outcome leaves it unknown.
  const commandRead = observed.commandOutcome === 'read' && typeof observed.command === 'string';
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
 * must answer. With an `expectedStartTime`, ONE observation validates the recorded birth and
 * answers the command it carried.
 */
export function observedDarwinField(
  pid: number,
  field: 'lstart=' | 'command=' | 'state=',
  onRefusal?: ProcessIdentityReadRefusalObserver,
  expectedStartTime?: string,
): string | null | undefined {
  const observer = boundObserver();
  if (observer === undefined) return undefined;
  const observed = observedIdentityFrom(observer, pid);
  if (observed.outcome === 'observed') {
    if (expectedStartTime !== undefined && observed.startTime !== expectedStartTime) return null;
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
 * The bound reader's answers for a batch, or `undefined` when the process table must answer; an
 * unanswered pid stays unknown, never absent.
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

// Registering on load hands the read layer these answers to whoever loads this module; before
// any load the slot is empty and the process table answers.
setDarwinIdentityReader({
  observedDarwinField,
  observedDarwinIdentityRows,
  observedDarwinIdentityObservations,
  listHostProcessIdentities,
  currentDarwinIdentityObserver,
});
