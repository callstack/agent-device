import fs from 'node:fs';
import { isCommandTimeoutError } from './exec.ts';
import {
  ERRNO_CODE,
  isProcessAlive,
  processStartTimesDiffer,
  isProcessZombie,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessIdentityFacts,
  readProcessStartTime,
  type HostProcessIdentityObservation,
} from './host-process.ts';
import { currentDarwinIdentityObserver } from './exec.ts';
import type { DarwinIdentityObserver, ProcessIdentityReadFailure } from './host-process-types.ts';

export type OwnerIdentity = {
  pid: number;
  startTime: string | null;
};

/** Why an identity read produced no evidence: nested diagnostics, not thrown reasons; denied and toolMissing stay distinct, and neither proves a sandbox. */
export const PROCESS_IDENTITY_READ_REASONS = {
  denied: 'process-identity-read-denied',
  toolMissing: 'process-identity-tool-missing',
  timeout: 'process-identity-read-timeout',
  failed: 'process-identity-read-failed',
} as const;

/** One {@link PROCESS_IDENTITY_READ_REASONS} spelling: the nested evidence discriminator. */
export type ProcessIdentityReadUnavailableReason =
  (typeof PROCESS_IDENTITY_READ_REASONS)[keyof typeof PROCESS_IDENTITY_READ_REASONS];

/** Why an identity read produced no evidence: the refusal, the tool it ran, and the errno when one came. */
export type ProcessIdentityReadUnavailable = Readonly<{
  reason: ProcessIdentityReadUnavailableReason;
  tool: string;
  errno?: string;
}>;

/** Whether the read never ran — refused, or the tool not installed — rather than ran and failed or timed out. */
export function isProcessIdentityReadRefusal(unavailable: ProcessIdentityReadUnavailable): boolean {
  return (
    unavailable.reason === PROCESS_IDENTITY_READ_REASONS.denied ||
    unavailable.reason === PROCESS_IDENTITY_READ_REASONS.toolMissing
  );
}

/** The typed reason a failed read names, classified from the errno exec reported, never its message. */
export function classifyProcessIdentityReadFailure(
  failure: ProcessIdentityReadFailure,
): ProcessIdentityReadUnavailable {
  const { error, tool } = failure;
  if (isCommandTimeoutError(error)) return { reason: PROCESS_IDENTITY_READ_REASONS.timeout, tool };
  const errno = readExecErrnoCode(error);
  if (errno === 'EPERM' || errno === 'EACCES')
    return { reason: PROCESS_IDENTITY_READ_REASONS.denied, tool, errno };
  if (errno === 'ENOENT') return { reason: PROCESS_IDENTITY_READ_REASONS.toolMissing, tool, errno };
  return {
    reason: PROCESS_IDENTITY_READ_REASONS.failed,
    tool,
    ...(errno !== undefined ? { errno } : {}),
  };
}

/** Walks the cause chain exec leaves under its own error for the errno it reported, if any. */
function readExecErrnoCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && ERRNO_CODE.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** This process's identity, with the failure of the read that answered nothing, when it failed. */
export type OwnerIdentityEvidence = OwnerIdentity &
  Readonly<{ unavailable?: ProcessIdentityReadUnavailable }>;

/** A process id accepted by Node's native signal API. */
export function isProcessPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
}

export type OwnerLiveness =
  | 'live'
  | 'owner-process-dead'
  | 'owner-process-reused'
  | 'owner-state-dir-gone'
  | 'unknown';

/** The remembered answer keeps the reader that produced it: an answer proves only the reader that wrote it. */
type RememberedOwnerIdentity = Readonly<OwnerIdentity> & {
  reader: DarwinIdentityObserver | undefined;
};

let currentOwnerIdentity: RememberedOwnerIdentity | undefined;

/**
 * This process's identity. A process's own start time never changes, so the first readable answer
 * is kept for the life of the process and every later call is free — but only under the reader
 * that produced it. A remembered answer never crosses a reader change: an identity read before
 * the plugin bound must not serve the reader the plugin binds, and a scope switch swaps readers
 * even inside one process. An unreadable start time is not kept: the next call asks the host
 * again rather than recording an owner without one.
 */
export function readCurrentOwnerIdentity(): OwnerIdentity {
  const reader = currentDarwinIdentityObserver();
  return (
    rememberedOwnerIdentity(reader) ??
    rememberOwnerIdentity(readProcessStartTime(process.pid), reader)
  );
}

/**
 * {@link readCurrentOwnerIdentity} with the failure of that same POSIX read; the remembering rule
 * is unchanged. Windows keeps its answer without this channel.
 */
export function readCurrentOwnerIdentityEvidence(): OwnerIdentityEvidence {
  const reader = currentDarwinIdentityObserver();
  const remembered = rememberedOwnerIdentity(reader);
  if (remembered) return remembered;
  let unavailable: ProcessIdentityReadUnavailable | undefined;
  const startTime = readProcessStartTime(process.pid, (failure) => {
    unavailable = classifyProcessIdentityReadFailure(failure);
  });
  const identity = rememberOwnerIdentity(startTime, reader);
  return unavailable ? { ...identity, unavailable } : identity;
}

/** {@link readCurrentOwnerIdentity} for a caller that is already waiting: no blocking `ps`. */
export async function readCurrentOwnerIdentityAsync(): Promise<OwnerIdentity> {
  const reader = currentDarwinIdentityObserver();
  return (
    rememberedOwnerIdentity(reader) ??
    rememberOwnerIdentity((await readProcessIdentityFacts(process.pid)).startTime, reader)
  );
}

/** The remembered answer serves only the pid it was read for and the reader that produced it. */
function rememberedOwnerIdentity(
  reader: DarwinIdentityObserver | undefined,
): OwnerIdentity | undefined {
  if (
    currentOwnerIdentity === undefined ||
    currentOwnerIdentity.pid !== process.pid ||
    currentOwnerIdentity.reader !== reader
  ) {
    return undefined;
  }
  return { pid: currentOwnerIdentity.pid, startTime: currentOwnerIdentity.startTime };
}

function rememberOwnerIdentity(
  startTime: string | null,
  reader: DarwinIdentityObserver | undefined,
): OwnerIdentity {
  const identity = { pid: process.pid, startTime };
  if (startTime !== null) currentOwnerIdentity = Object.freeze({ ...identity, reader });
  return identity;
}

export function ownerIdentityMatches(
  left: Pick<OwnerIdentity, 'pid' | 'startTime'>,
  right: Pick<OwnerIdentity, 'pid' | 'startTime'>,
): boolean {
  return left.pid === right.pid && left.startTime === right.startTime;
}

/**
 * Positive proof that two records name DIFFERENT processes. Deliberately not
 * the negation of {@link ownerIdentityMatches}: equal pids with an unreadable
 * start time on either side are unproven rather than different, so a caller
 * that acts on this can never mistake one owner for two and hand its resource
 * away.
 */
export function ownerIdentityDiffers(
  left: Pick<OwnerIdentity, 'pid' | 'startTime'>,
  right: Pick<OwnerIdentity, 'pid' | 'startTime'>,
): boolean {
  if (left.pid !== right.pid) return true;
  return processStartTimesDiffer(left.startTime, right.startTime);
}

/**
 * This is deliberately proof-oriented, in both directions. A filesystem read
 * error is not proof that an owner state directory disappeared, so callers
 * must surface it as an unknown owner rather than treating the resource as
 * free. Likewise a failed `ps` read (it shells out with a short timeout and
 * loses under CPU contention) is not proof the owner died, so it never
 * condemns a pid that kill(pid, 0) says is alive. Death is only concluded
 * from positive evidence: the pid is gone or the process is a zombie (already
 * terminated, merely unreaped). A different readable start time proves PID
 * reuse, but remains a distinct result so each ownership policy must decide
 * explicitly whether that proof permits recovery. An unreadable start time is
 * not proof of reuse. An owner recorded without a start time stays fail-closed
 * while its pid is alive: there is no same-clock-domain proof of birth order (wall-clock
 * arithmetic over `ps etime` shifts under clock steps), and misreading a live
 * owner as recycled would let a waiter steal a held resource.
 */
export function classifyOwnerLiveness(params: {
  owner: Pick<OwnerIdentity, 'pid' | 'startTime'>;
  stateDir?: string;
}): OwnerLiveness {
  // One process-table snapshot answers the whole judgment. State and start time
  // read as two probes double the cost of every lock-ownership poll on hosts
  // where a probe starts a fresh process tool, and one snapshot also judges both
  // facts at the same instant instead of stitching two separate host answers.
  const guarded = guardOwnerPid(params.owner);
  if (guarded) return guarded;
  const observation =
    readHostProcessIdentityObservations([params.owner.pid]).get(params.owner.pid) ?? null;
  return classifyLiveOwnerFromObservation(params, observation);
}

/**
 * {@link classifyOwnerLiveness} off the event loop, for a caller that is already waiting. A pid
 * that `kill(pid, 0)` already proves dead is judged without running the process tool at all.
 */
export async function classifyOwnerLivenessAsync(params: {
  owner: Pick<OwnerIdentity, 'pid' | 'startTime'>;
  stateDir?: string;
}): Promise<OwnerLiveness> {
  const guarded = guardOwnerPid(params.owner);
  if (guarded) return guarded;
  const observations = await readHostProcessIdentityObservationsAsync([params.owner.pid]);
  return classifyOwnerLivenessFromObservation(params, observations.get(params.owner.pid) ?? null);
}

export function classifyOwnerLivenessFromObservation(
  params: {
    owner: Pick<OwnerIdentity, 'pid' | 'startTime'>;
    stateDir?: string;
  },
  observation?: HostProcessIdentityObservation | null,
): OwnerLiveness {
  // The snapshot was taken before this call, so the guards run again here: a
  // claim whose owner died between snapshot and judgment must read dead.
  const guarded = guardOwnerPid(params.owner);
  if (guarded) return guarded;
  return classifyLiveOwnerFromObservation(params, observation);
}

/** The verdicts provable from the pid alone; undefined means the caller may probe on. */
function guardOwnerPid(owner: Pick<OwnerIdentity, 'pid' | 'startTime'>): OwnerLiveness | undefined {
  if (!isProcessPid(owner.pid)) return 'unknown';
  if (!isProcessAlive(owner.pid)) return 'owner-process-dead';
  return undefined;
}

/** Judges an owner the caller has established as a live, valid pid; probes no liveness. */
function classifyLiveOwnerFromObservation(
  params: {
    owner: Pick<OwnerIdentity, 'pid' | 'startTime'>;
    stateDir?: string;
  },
  observation?: HostProcessIdentityObservation | null,
): OwnerLiveness {
  const { owner, stateDir } = params;
  if (hostSaysZombie(owner, observation)) return 'owner-process-dead';
  if (owner.startTime && provesPidReused(owner, observation)) return 'owner-process-reused';
  return stateDir ? classifyOwnerStateDirectory(stateDir) : 'live';
}

/**
 * Whether the host calls this owner a zombie. An `undefined` observation means
 * no snapshot was taken and the field probe answers; a `null` observation is a
 * completed snapshot that did not list the pid, which is unknown evidence and
 * never a zombie claim.
 */
function hostSaysZombie(
  owner: Pick<OwnerIdentity, 'pid'>,
  observation: HostProcessIdentityObservation | null | undefined,
): boolean {
  if (observation === undefined) return isProcessZombie(owner.pid);
  return observation?.state.startsWith('Z') ?? false;
}

/**
 * Whether the recorded birth time proves the pid changed hands. Only a
 * readable current start time that differs from the record proves reuse; an
 * `undefined` observation falls back to the field probe, and a host that did
 * not answer is unknown evidence, never proof.
 */
function provesPidReused(
  owner: Pick<OwnerIdentity, 'pid' | 'startTime'>,
  observation: HostProcessIdentityObservation | null | undefined,
): boolean {
  const currentStartTime =
    observation === undefined ? readProcessStartTime(owner.pid) : (observation?.startTime ?? null);
  return processStartTimesDiffer(currentStartTime, owner.startTime);
}

function classifyOwnerStateDirectory(stateDir: string): OwnerLiveness {
  try {
    fs.statSync(stateDir);
    return 'live';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'owner-state-dir-gone';
    return 'unknown';
  }
}

export type GuardHolder = Readonly<{
  pid: number;
  startTime: string | null;
  token: string;
  pidNamespace?: string;
}>;

// The boot ID scopes a Linux namespace inode to its kernel. The proc mount must resolve our PID
// in the same namespace as process.kill, or start-time observations cannot prove ownership.
export function currentGuardPidNamespace(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    if (!procStatusProvesOwnPidNamespace(status, process.pid)) return undefined;
    const namespace = fs.readlinkSync('/proc/self/ns/pid');
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (bootId && /^pid:\[\d+\]$/.test(namespace)) return `${bootId}:${namespace}`;
  } catch {
    // When proc is unavailable, the holder cannot be proven gone.
  }
  return undefined;
}

/**
 * True only when `/proc/self/status` was read through a proc mount of the caller's own PID
 * namespace. `NSpid` lists the caller's PID from the mount's namespace inward, so one entry equal to
 * `pid` is that proof. An ancestor's mount lists more entries, even when the numbers coincide, and
 * resolves other PIDs in the ancestor namespace. A kernel without `NSpid` gives no proof.
 */
export function procStatusProvesOwnPidNamespace(status: string, pid: number): boolean {
  const line = status.split('\n').find((entry) => entry.startsWith('NSpid:'));
  if (line === undefined) return false;
  const pids = line.slice('NSpid:'.length).trim().split(/\s+/);
  return pids.length === 1 && pids[0] === String(pid);
}

export function canObserveGuardHolder(holder: GuardHolder): boolean {
  if (process.platform !== 'linux') return holder.pidNamespace === undefined;
  return holder.pidNamespace !== undefined && holder.pidNamespace === currentGuardPidNamespace();
}

const GUARD_TOKEN = /^[0-9a-f-]{36}$/;

export function readGuardHolder(
  mutexPath: string,
): { holder: GuardHolder; ageMs: number } | undefined {
  let contents: string;
  let ageMs: number;
  try {
    contents = fs.readFileSync(mutexPath, 'utf8');
    ageMs = Date.now() - fs.statSync(mutexPath).mtimeMs;
  } catch {
    // Absent, a legacy directory guard, or unreadable: nothing here names a holder to judge.
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (!isProcessPid(record.pid) || typeof record.token !== 'string') return undefined;
  if (!GUARD_TOKEN.test(record.token)) return undefined;
  if (record.startTime !== null && typeof record.startTime !== 'string') return undefined;
  return {
    holder: {
      pid: record.pid,
      startTime: record.startTime,
      token: record.token,
      pidNamespace: typeof record.pidNamespace === 'string' ? record.pidNamespace : undefined,
    },
    ageMs,
  };
}
