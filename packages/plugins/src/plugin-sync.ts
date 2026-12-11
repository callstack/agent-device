import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { writeStderrBestEffort } from '@agent-device/host-kit/stderr';
import { isRecord } from '@agent-device/kernel/record';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { SyncFailure, SyncPublication, SyncSession, SyncTarget } from './store-sync.ts';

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
  | { result: 'success' }
  | { result: 'failed'; failure: SyncFailure; expiresAt: number }
);

export type SyncOutcome =
  | { kind: 'current' }
  | { kind: 'updated' }
  | { kind: 'deferred'; reason: 'busy' | 'denied' | 'superseded' }
  | { kind: 'failed'; failure: SyncFailure };

export type SyncState =
  | { kind: 'checking'; core: string; config?: string }
  | { kind: 'staging'; core: string; config: string; targets: readonly SyncTarget[] }
  | { kind: 'committed' }
  | { kind: 'done'; outcome: SyncOutcome };

export type SyncEvent =
  | { kind: 'observed'; supported: boolean; config?: string; stamp?: SyncStamp; now: number }
  | { kind: 'inspected'; config?: string; targets: SyncTarget[] }
  | { kind: 'validated' }
  | SyncPublication
  | { kind: 'recorded' }
  | { kind: 'denied' }
  | { kind: 'failed'; failure: SyncFailure; now: number };

export type SyncEffect =
  | { kind: 'inspect' }
  | { kind: 'stage'; targets: readonly SyncTarget[] }
  | { kind: 'publish' }
  | { kind: 'record'; stamp: SyncStamp };

/** One step: the next state, and the effect the interpreter performs to produce the next event. */
export type SyncStep = { state: SyncState; effect?: SyncEffect };

const done = (outcome: SyncOutcome, effect?: SyncEffect): SyncStep =>
  effect ? { state: { kind: 'done', outcome }, effect } : { state: { kind: 'done', outcome } };
const CURRENT: SyncOutcome = { kind: 'current' };
const deferred = (reason: 'busy' | 'denied' | 'superseded'): SyncOutcome => ({
  kind: 'deferred',
  reason,
});

/** A failure is recorded against the config it was seen with, so it retries once that changes. */
function failed(core: string, config: string | undefined, failure: SyncFailure, now: number) {
  const expiresAt = now + RETRY_AFTER_MS;
  if (config === undefined) return done({ kind: 'failed', failure });
  const stamp: SyncStamp = { core, config, result: 'failed', failure, expiresAt };
  return done({ kind: 'failed', failure }, { kind: 'record', stamp });
}

/**
 * The core-release sync as a pure transition. A hit is a record for this core and this config file
 * that succeeded, or failed less than five minutes ago. Staging runs without the store lock;
 * publication takes it, so the committed state is entered before the success record is written and
 * a failed record keeps the update.
 */
export function transition(state: SyncState, event: SyncEvent): SyncStep {
  switch (state.kind) {
    case 'checking':
      return check(state, event);
    case 'staging':
      return stage(state, event);
    case 'committed':
      return done({ kind: 'updated' });
    case 'done':
      return { state };
  }
}

function check(state: Extract<SyncState, { kind: 'checking' }>, event: SyncEvent): SyncStep {
  const { core } = state;
  switch (event.kind) {
    case 'observed':
      if (!event.supported || event.config === undefined || isHit(event, core, event.config))
        return done(CURRENT);
      return {
        state: { kind: 'checking', core, config: event.config },
        effect: { kind: 'inspect' },
      };
    case 'inspected': {
      const { config, targets } = event;
      if (config === undefined) return done(CURRENT);
      if (targets.length === 0)
        return done(CURRENT, { kind: 'record', stamp: { core, config, result: 'success' } });
      return {
        state: { kind: 'staging', core, config, targets },
        effect: { kind: 'stage', targets },
      };
    }
    case 'failed':
      return failed(core, state.config, event.failure, event.now);
    default:
      return done(deferred('denied'));
  }
}

function stage(state: Extract<SyncState, { kind: 'staging' }>, event: SyncEvent): SyncStep {
  switch (event.kind) {
    case 'validated':
      return { state, effect: { kind: 'publish' } };
    case 'published':
      // A config another writer replaced right after publication gets no record.
      if (event.config === undefined) return done({ kind: 'updated' });
      return {
        state: { kind: 'committed' },
        effect: {
          kind: 'record',
          stamp: { core: state.core, config: event.config, result: 'success' },
        },
      };
    case 'failed':
      return failed(state.core, state.config, event.failure, event.now);
    case 'contended':
      return done(deferred('busy'));
    case 'superseded':
      return done(deferred('superseded'));
    default:
      return done(deferred('denied'));
  }
}

function isHit(event: { stamp?: SyncStamp; now: number }, core: string, config: string) {
  const { stamp } = event;
  if (stamp?.core !== core || stamp.config !== config) return false;
  return stamp.result === 'success' || event.now < stamp.expiresAt;
}

const invocation = new AsyncLocalStorage<Map<string, Promise<SyncOutcome>>>();

/**
 * Runs `task` as one invocation: each plugin home is prepared at most once inside it, whichever
 * route or transport asks first, whatever host object it carries.
 */
export function withPluginPreparation<T>(task: () => Promise<T>): Promise<T> {
  return invocation.run(new Map(), task);
}

/**
 * Moves the installed bare first-party plugins of this host's plugin home to the releases of
 * `core`. Advisory: it never rejects, and it reports through bounded stderr lines only.
 */
export function prepareInstalledPlugins(
  host: HostEnvironment,
  core?: string,
  write: (text: string) => void = writeStderrBestEffort,
): Promise<SyncOutcome> {
  let configPath: string;
  try {
    configPath = resolveUserConfigPath(host.env);
  } catch {
    // An unresolvable plugin home has nothing to prepare; the command reports it if it needs one.
    return Promise.resolve(deferred('denied'));
  }
  const prepared = invocation.getStore();
  const existing = prepared?.get(configPath);
  if (existing) return existing;
  const say = (line: string) => {
    try {
      write(`${line}\n`);
    } catch {
      // A notice that cannot be written never ends the command.
    }
  };
  // The heavier store, file and version modules load only once a preparation runs.
  const preparation = (async () => {
    const release = core ?? (await import('@agent-device/host-kit/version')).readVersion();
    return await reconcile(host.env, release, say);
  })().catch(() => deferred('denied'));
  prepared?.set(configPath, preparation);
  return preparation;
}

async function reconcile(
  env: NodeJS.ProcessEnv,
  core: string,
  say: (line: string) => void,
): Promise<SyncOutcome> {
  let session: SyncSession | undefined;
  const perform = async (effect: SyncEffect): Promise<SyncEvent> => {
    const now = Date.now();
    try {
      switch (effect.kind) {
        case 'inspect': {
          session = (await import('./store-sync.ts')).openSyncSession(env);
          const { config } = session;
          return {
            kind: 'inspected',
            targets: await session.stale(core),
            ...(config === undefined ? {} : { config }),
          };
        }
        case 'stage': {
          say(`Updating installed first-party plugins for agent-device ${core}.`);
          const staged = await session!.stage(effect.targets);
          return staged.ok
            ? { kind: 'validated' }
            : { kind: 'failed', failure: staged.failure, now };
        }
        case 'publish':
          return await session!.publish(LOCK_WAIT_MS);
        case 'record':
          await writeSyncStamp(env, effect.stamp);
          return { kind: 'recorded' };
      }
    } catch (error) {
      session?.discard();
      return eventForError(error, now);
    }
  };
  let step = transition({ kind: 'checking', core }, await observe(env, core));
  while (step.effect) {
    const event = await perform(step.effect);
    if (step.state.kind === 'done') break;
    step = transition(step.state, event);
  }
  // Every state without an effect is done.
  const outcome = step.state.kind === 'done' ? step.state.outcome : CURRENT;
  const line = lineFor(outcome);
  if (line) say(line);
  return outcome;
}

async function observe(env: NodeJS.ProcessEnv, core: string): Promise<SyncEvent> {
  const now = Date.now();
  const [{ firstPartyPluginVersion }, { readFileIdentity }] = await Promise.all([
    import('@agent-device/contracts/plugin-installation'),
    import('@agent-device/host-kit/file'),
  ]);
  if (firstPartyPluginVersion(core) === undefined)
    return { kind: 'observed', supported: false, now };
  try {
    const config = readFileIdentity(resolveUserConfigPath(env));
    if (config === undefined) return { kind: 'observed', supported: true, now };
    const stamp = readSyncStamp(env);
    return { kind: 'observed', supported: true, config, now, ...(stamp && { stamp }) };
  } catch {
    return { kind: 'denied' };
  }
}

function eventForError(error: unknown, now: number): SyncEvent {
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
    value.result === 'success' ||
    (value.result === 'failed' &&
      FAILURES.includes(value.failure) &&
      Number.isFinite(value.expiresAt));
  return valid ? (value as SyncStamp) : undefined;
}

async function writeSyncStamp(env: NodeJS.ProcessEnv, stamp: SyncStamp): Promise<void> {
  const { publishFileSync } = await import('@agent-device/host-kit/file');
  publishFileSync({
    destination: stampPath(env),
    contents: `${JSON.stringify(stamp)}\n`,
    mode: 0o600,
  });
}
