import fs from 'node:fs';
import path from 'node:path';
import { firstPartyPluginVersion } from '@agent-device/contracts/plugin-installation';
import { PROCESS_LOCK_REASONS, publishFileSync } from '@agent-device/host-kit/file';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { isRecord } from '@agent-device/kernel/record';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { SyncFailure, SyncSession, SyncTarget } from './store.ts';

const RETRY_AFTER_MS = 5 * 60_000;
const LOCK_WAIT_MS = 2_000;
const FAILURES: readonly unknown[] = [
  'offline',
  'release unavailable',
  'validation failed',
  'install failed',
] satisfies SyncFailure[];
const DENIED_CODES: readonly unknown[] = ['EACCES', 'EPERM', 'EROFS'];

/** What a plugin home last recorded for one core release and one config file. */
export type SyncStamp = { core: string; config: string } & (
  | { result: 'pending' }
  | { result: 'success' }
  | { result: 'failed'; failure: SyncFailure; expiresAt: number }
);

export type SyncOutcome =
  | { kind: 'current' }
  | { kind: 'updated' }
  | { kind: 'deferred'; reason: 'busy' | 'denied' | 'superseded' }
  | { kind: 'failed'; failure: SyncFailure };

export type SyncState =
  | { kind: 'checking'; core: string }
  | { kind: 'locked'; core: string }
  | { kind: 'pending'; core: string; config: string; targets: readonly SyncTarget[] }
  | { kind: 'staging'; core: string; config: string; targets: readonly SyncTarget[] }
  | { kind: 'committed' }
  | { kind: 'done'; outcome: SyncOutcome };

export type SyncEvent =
  | { kind: 'observed'; supported: boolean; config?: string; stamp?: SyncStamp; now: number }
  | { kind: 'acquired' }
  | { kind: 'contended' }
  | { kind: 'denied' }
  | { kind: 'inspected'; config?: string; stamp?: SyncStamp; targets: SyncTarget[]; now: number }
  | { kind: 'recorded' }
  | { kind: 'validated' }
  | { kind: 'superseded' }
  | { kind: 'published'; config: string }
  | { kind: 'failed'; failure: SyncFailure; now: number };

export type SyncEffect =
  | { kind: 'lock' }
  | { kind: 'inspect' }
  | { kind: 'record'; stamp: SyncStamp }
  | { kind: 'stage'; targets: readonly SyncTarget[] }
  | { kind: 'publish' };

/** One step: the next state, and the effect the interpreter performs to produce the next event. */
export type SyncStep = { state: SyncState; effect?: SyncEffect };

const done = (outcome: SyncOutcome, effect?: SyncEffect): SyncStep =>
  effect ? { state: { kind: 'done', outcome }, effect } : { state: { kind: 'done', outcome } };
const CURRENT: SyncOutcome = { kind: 'current' };
const deferred = (reason: 'busy' | 'denied' | 'superseded'): SyncOutcome => ({
  kind: 'deferred',
  reason,
});
const record = (stamp: SyncStamp): SyncEffect => ({ kind: 'record', stamp });

/**
 * The core-release sync as a pure transition. A hit is a record for this core and this config file
 * that succeeded, or failed less than five minutes ago. Pending marks an install in progress and is
 * never a hit: the next lock holder inspects again. A record is written only under the lock, and
 * the committed state is entered before the success record, so a failed record keeps the update.
 */
export function transition(state: SyncState, event: SyncEvent): SyncStep {
  switch (state.kind) {
    case 'checking':
      return check(state.core, event);
    case 'locked':
      if (event.kind === 'inspected') return inspect(state.core, event);
      return done(
        event.kind === 'failed' ? { kind: 'failed', failure: event.failure } : deferred('denied'),
      );
    case 'pending':
      if (event.kind !== 'recorded') return done(deferred('denied'));
      return {
        state: { ...state, kind: 'staging' },
        effect: { kind: 'stage', targets: state.targets },
      };
    case 'staging':
      return stage(state, event);
    case 'committed':
      return done({ kind: 'updated' });
    case 'done':
      return { state };
  }
}

function check(core: string, event: SyncEvent): SyncStep {
  switch (event.kind) {
    case 'observed':
      if (!event.supported || event.config === undefined) return done(CURRENT);
      return isHit(event.stamp, core, event.config, event.now)
        ? done(CURRENT)
        : { state: { kind: 'checking', core }, effect: { kind: 'lock' } };
    case 'acquired':
      return { state: { kind: 'locked', core }, effect: { kind: 'inspect' } };
    case 'contended':
      return done(deferred('busy'));
    case 'failed':
      return done({ kind: 'failed', failure: event.failure });
    default:
      return done(deferred('denied'));
  }
}

function inspect(core: string, event: Extract<SyncEvent, { kind: 'inspected' }>): SyncStep {
  const { config, targets } = event;
  if (config === undefined || isHit(event.stamp, core, config, event.now)) return done(CURRENT);
  if (targets.length === 0) return done(CURRENT, record({ core, config, result: 'success' }));
  const state: SyncState = { kind: 'pending', core, config, targets };
  return { state, effect: record({ core, config, result: 'pending' }) };
}

function stage(state: Extract<SyncState, { kind: 'staging' }>, event: SyncEvent): SyncStep {
  const { core, config } = state;
  switch (event.kind) {
    case 'validated':
      return { state, effect: { kind: 'publish' } };
    case 'published':
      return {
        state: { kind: 'committed' },
        effect: record({ core, config: event.config, result: 'success' }),
      };
    case 'failed': {
      const { failure } = event;
      const expiresAt = event.now + RETRY_AFTER_MS;
      return done(
        { kind: 'failed', failure },
        record({ core, config, result: 'failed', failure, expiresAt }),
      );
    }
    case 'superseded':
      return done(deferred('superseded'));
    default:
      return done(deferred('denied'));
  }
}

function isHit(stamp: SyncStamp | undefined, core: string, config: string, now: number): boolean {
  if (stamp?.core !== core || stamp.config !== config) return false;
  return stamp.result === 'success' || (stamp.result === 'failed' && now < stamp.expiresAt);
}

const preparations = new WeakMap<HostEnvironment, Map<string, Promise<SyncOutcome>>>();

/**
 * Moves the installed bare first-party plugins of this host's plugin home to the releases of
 * `core`. One invocation prepares each plugin home once, whoever asks first. Advisory: it never
 * rejects, and it reports through bounded stderr lines only.
 */
export function prepareInstalledPlugins(
  host: HostEnvironment,
  core: string,
  write: (text: string) => void = writeStderrBestEffort,
): Promise<SyncOutcome> {
  const homes = preparations.get(host) ?? new Map<string, Promise<SyncOutcome>>();
  preparations.set(host, homes);
  const configPath = resolveUserConfigPath(host.env);
  let preparation = homes.get(configPath);
  if (!preparation) {
    preparation = reconcile(host.env, core, (line) => {
      try {
        write(`${line}\n`);
      } catch {
        // A notice that cannot be written never ends the command.
      }
    });
    homes.set(configPath, preparation);
  }
  return preparation;
}

async function reconcile(
  env: NodeJS.ProcessEnv,
  core: string,
  say: (line: string) => void,
): Promise<SyncOutcome> {
  let session: SyncSession | undefined;
  const identity = () => readConfigIdentity(env);
  const perform = async (effect: SyncEffect): Promise<SyncEvent> => {
    const now = Date.now();
    try {
      switch (effect.kind) {
        case 'lock':
          session = await (await import('./store.ts')).openSyncSession(env, LOCK_WAIT_MS, identity);
          return { kind: 'acquired' };
        case 'inspect': {
          const targets = await session!.stale(core);
          const { config } = session!;
          const stamp = readSyncStamp(env);
          return {
            kind: 'inspected',
            targets,
            now,
            ...(config && { config }),
            ...(stamp && { stamp }),
          };
        }
        case 'record':
          writeSyncStamp(env, effect.stamp);
          return { kind: 'recorded' };
        case 'stage': {
          say(`Updating installed first-party plugins for agent-device ${core}.`);
          const staged = await session!.stage(effect.targets);
          return staged.ok
            ? { kind: 'validated' }
            : { kind: 'failed', failure: staged.failure, now };
        }
        case 'publish':
          return session!.publish(identity) === 'published'
            ? { kind: 'published', config: identity()! }
            : { kind: 'superseded' };
      }
    } catch (error) {
      session?.discard();
      return eventForError(error, now);
    }
  };
  let step = transition({ kind: 'checking', core }, observe(env, core));
  try {
    while (step.effect) {
      const event = await perform(step.effect);
      if (step.state.kind === 'done') break;
      step = transition(step.state, event);
    }
  } finally {
    // A release error after the outcome is settled changes nothing: the lock recovers its owner.
    await session?.release().catch(() => {});
  }
  // Every state without an effect is done.
  const outcome = step.state.kind === 'done' ? step.state.outcome : CURRENT;
  const line = lineFor(outcome);
  if (line) say(line);
  return outcome;
}

function observe(env: NodeJS.ProcessEnv, core: string): SyncEvent {
  const now = Date.now();
  if (firstPartyPluginVersion(core) === undefined)
    return { kind: 'observed', supported: false, now };
  try {
    const config = readConfigIdentity(env);
    if (config === undefined) return { kind: 'observed', supported: true, now };
    return { kind: 'observed', supported: true, config, stamp: readSyncStamp(env), now };
  } catch {
    return { kind: 'denied' };
  }
}

function eventForError(error: unknown, now: number): SyncEvent {
  const details = isRecord(error) && isRecord(error.details) ? error.details : undefined;
  if (details?.reason === PROCESS_LOCK_REASONS.timeout.reason) return { kind: 'contended' };
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause)
    if (DENIED_CODES.includes((cause as NodeJS.ErrnoException).code)) return { kind: 'denied' };
  return { kind: 'failed', failure: 'install failed', now };
}

// A config edit made while npm ran wins silently; the next invocation reconciles it.
const DEFERRED_LINES = {
  busy: 'Plugin update in progress. Continuing with the installed plugins.',
  denied: 'Cannot access the plugin home for synchronization. Check its permissions.',
  superseded: undefined,
};

function lineFor(outcome: SyncOutcome): string | undefined {
  if (outcome.kind === 'failed')
    return `Plugin update failed (${outcome.failure}). Retrying on first use after five minutes.`;
  return outcome.kind === 'deferred' ? DEFERRED_LINES[outcome.reason] : undefined;
}

/** Device, inode, size and nanosecond ctime: an atomic replacement by any writer changes it. */
function readConfigIdentity(env: NodeJS.ProcessEnv): string | undefined {
  const stat = fs.statSync(resolveUserConfigPath(env), { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`;
}

function stampPath(env: NodeJS.ProcessEnv): string {
  return path.join(path.dirname(resolveUserConfigPath(env)), 'plugin-sync.json');
}

/** A record that is not JSON, or not valid for its result, reads as no record. */
function readSyncStamp(env: NodeJS.ProcessEnv): SyncStamp | undefined {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(stampPath(env), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
  if (!isRecord(value) || typeof value.core !== 'string' || typeof value.config !== 'string')
    return undefined;
  const valid =
    value.result === 'pending' ||
    value.result === 'success' ||
    (value.result === 'failed' &&
      FAILURES.includes(value.failure) &&
      Number.isFinite(value.expiresAt));
  return valid ? (value as SyncStamp) : undefined;
}

function writeSyncStamp(env: NodeJS.ProcessEnv, stamp: SyncStamp): void {
  publishFileSync({
    destination: stampPath(env),
    contents: `${JSON.stringify(stamp)}\n`,
    mode: 0o600,
  });
}

/** Writes one notice to stderr. A closed or failing stream drops it instead of raising. */
function writeStderrBestEffort(text: string): void {
  const stream = process.stderr;
  if (stream.writable === false) return;
  // A failed write calls back before it emits `error`, so the listener stays for that event only.
  const swallow = () => {};
  stream.once('error', swallow);
  try {
    stream.write(text, (error) => {
      if (!error) stream.removeListener('error', swallow);
    });
  } catch {
    stream.removeListener('error', swallow);
  }
}
