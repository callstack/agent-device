import fs from 'node:fs';
import path from 'node:path';
import { firstPartyPluginVersion } from '@agent-device/contracts/plugin-installation';
import { publishFileSync } from '@agent-device/host-kit/file';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { isRecord } from '@agent-device/kernel/record';
import type { PluginSyncHooks } from './store.ts';

const STAMP_SCHEMA = 1;
const RETRY_AFTER_MS = 5 * 60_000;
const LOCK_WAIT_MS = 2_000;
const SYNC_FAILURES = [
  'offline',
  'release unavailable',
  'validation failed',
  'install failed',
] as const;

/** The bounded cause of a failed core-release sync. It never carries npm output. */
export type PluginSyncFailure = (typeof SYNC_FAILURES)[number];

/** Why a sync did not commit: a bounded failure, or a reason it stepped aside. */
export type PluginSyncOutcome = PluginSyncFailure | 'busy' | 'denied' | 'superseded';

// The environments whose plugin home this process already reconciled. A CLI run captures one
// environment, so its connect preflight and its daemon launch share a single check.
const reconciled = new WeakSet<NodeJS.ProcessEnv>();

type SyncState =
  | { state: 'synced' }
  | { state: 'attempt'; retryAtMs: number }
  | { state: 'failed'; failure: PluginSyncFailure; retryAtMs: number };

/** The last sync of this home: which core it served and which config file it saw. */
type SyncStamp = { schema: typeof STAMP_SCHEMA; core: string; config: string } & SyncState;

type StampReading = 'synced' | 'cooling' | 'attempt' | 'miss';

const LINES = {
  updating: (version: string) =>
    `Updating installed first-party plugins for agent-device ${version}.`,
  busy: 'Plugin update in progress. Continuing with the installed plugins.',
  failed: (failure: PluginSyncFailure) =>
    `Plugin update failed (${failure}). Retrying on first use after five minutes.`,
  denied: 'Cannot access the plugin home for synchronization. Check its permissions.',
};

/**
 * Keeps bare first-party plugin selections on the running core's release. A home that already
 * matches costs one stamp read and one config stat, once per environment object. The sync is
 * advisory: it reports its outcome through `write`, best effort, and never throws.
 */
export async function syncInstalledPlugins(
  env: NodeJS.ProcessEnv,
  coreVersion: string,
  write: (text: string) => void = writeStderrBestEffort,
): Promise<void> {
  const version = firstPartyPluginVersion(coreVersion);
  if (version === undefined || reconciled.has(env)) return;
  reconciled.add(env);
  const say = (line: string) => {
    try {
      write(`${line}\n`);
    } catch {
      // A notice that cannot be written never ends the command.
    }
  };
  let reading: StampReading;
  try {
    const seen = readConfigIdentity(env);
    if (seen === undefined) return;
    reading = readStamp(readSyncStamp(env), version, seen);
  } catch {
    say(LINES.denied);
    return;
  }
  if (reading === 'synced' || reading === 'cooling') return;
  let outcome: PluginSyncOutcome | undefined;
  try {
    const store = await import('./store.ts');
    outcome = await store.syncFirstPartyPlugins(env, version, syncHooks(env, version, say));
  } catch {
    outcome = 'install failed';
  }
  const line = outcome && lineFor(outcome);
  if (line) say(line);
}

function syncHooks(
  env: NodeJS.ProcessEnv,
  version: string,
  say: (line: string) => void,
): PluginSyncHooks {
  let identity: string | undefined;
  const stamp = (config: string | undefined, state: SyncState) => {
    if (config !== undefined)
      writeSyncStamp(env, { schema: STAMP_SCHEMA, core: version, config, ...state });
  };
  return {
    lockTimeoutMs: LOCK_WAIT_MS,
    isSettled: () => {
      identity = readConfigIdentity(env);
      return identity === undefined || readStamp(readSyncStamp(env), version, identity) !== 'miss';
    },
    beforeStaging: () => {
      stamp(identity, { state: 'attempt', retryAtMs: Date.now() + RETRY_AFTER_MS });
      say(LINES.updating(version));
    },
    settle: (outcome) => {
      try {
        if (outcome === undefined) {
          // The committed config has a new identity; record that one.
          stamp(readConfigIdentity(env), { state: 'synced' });
          return;
        }
        if (!isSyncFailure(outcome.failure)) return;
        stamp(identity, {
          state: 'failed',
          failure: outcome.failure,
          retryAtMs: Date.now() + RETRY_AFTER_MS,
        });
      } catch {
        // Stamps are best effort: a missing one only repeats the check on next use.
      }
    },
  };
}

function lineFor(outcome: PluginSyncOutcome): string | undefined {
  switch (outcome) {
    case 'busy':
      return LINES.busy;
    case 'denied':
      return LINES.denied;
    case 'superseded':
      // The configuration changed while npm ran; the next invocation reconciles it.
      return undefined;
    default:
      return LINES.failed(outcome);
  }
}

function isSyncFailure(value: unknown): value is PluginSyncFailure {
  return (SYNC_FAILURES as readonly unknown[]).includes(value);
}

function readStamp(stamp: SyncStamp | undefined, core: string, config: string): StampReading {
  if (stamp?.core !== core || stamp.config !== config) return 'miss';
  if (stamp.state === 'synced') return 'synced';
  if (Date.now() >= stamp.retryAtMs) return 'miss';
  return stamp.state === 'failed' ? 'cooling' : 'attempt';
}

/** Device, inode, size and nanosecond ctime: an atomic replacement by any writer changes it. */
function readConfigIdentity(env: NodeJS.ProcessEnv): string | undefined {
  const stat = fs.statSync(resolveUserConfigPath(env), { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`;
}

function stampPath(env: NodeJS.ProcessEnv): string {
  return path.join(path.dirname(resolveUserConfigPath(env)), 'plugin-sync.json');
}

/** A record that is unreadable as JSON or invalid for its state reads as no record. */
function readSyncStamp(env: NodeJS.ProcessEnv): SyncStamp | undefined {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(stampPath(env), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
  if (
    !isRecord(value) ||
    value.schema !== STAMP_SCHEMA ||
    typeof value.core !== 'string' ||
    typeof value.config !== 'string'
  )
    return undefined;
  const deadline = Number.isFinite(value.retryAtMs);
  const valid =
    value.state === 'synced' ||
    (value.state === 'attempt' && deadline) ||
    (value.state === 'failed' && deadline && isSyncFailure(value.failure));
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
