import fs from 'node:fs';
import path from 'node:path';
import { firstPartyPluginVersion } from '@agent-device/contracts/plugin-installation';
import { PROCESS_LOCK_REASONS, publishFileSync } from '@agent-device/host-kit/file';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { asAppError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { PluginSyncError, PluginSyncFailure, PluginSyncHooks } from './store.ts';

const STAMP_SCHEMA = 1;
const RETRY_AFTER_MS = 5 * 60_000;
const LOCK_WAIT_MS = 2_000;
const DENIED_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

type SyncState =
  | { state: 'synced' }
  | { state: 'attempt'; retryAtMs: number }
  | { state: 'failed'; failure: PluginSyncFailure; retryAtMs: number };

/** The last sync of this home: which core it served and which config file it saw. */
type SyncStamp = { schema: typeof STAMP_SCHEMA; core: string; config: string } & SyncState;

type SyncErrorClass = typeof PluginSyncError;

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
 * matches costs one stamp read and one config stat. The sync is advisory: it writes its outcome
 * to `write` (stderr) and never throws.
 */
export async function syncInstalledPlugins(
  env: NodeJS.ProcessEnv,
  coreVersion: string,
  write: (text: string) => void,
): Promise<void> {
  const version = firstPartyPluginVersion(coreVersion);
  if (version === undefined) return;
  let store: typeof import('./store.ts') | undefined;
  try {
    const seen = readConfigIdentity(env);
    if (seen === undefined) return;
    const reading = readStamp(readSyncStamp(env), version, seen);
    if (reading === 'synced' || reading === 'cooling') return;
    store = await import('./store.ts');
    await store.syncFirstPartyPlugins(env, version, syncHooks(env, version, store, write));
  } catch (error) {
    write(`${lineFor(error, store?.PluginSyncError)}\n`);
  }
}

function syncHooks(
  env: NodeJS.ProcessEnv,
  version: string,
  store: typeof import('./store.ts'),
  write: (text: string) => void,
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
      write(`${LINES.updating(version)}\n`);
    },
    settle: (outcome) => {
      if (outcome === undefined) {
        // The committed config has a new identity; record that one.
        stamp(readConfigIdentity(env), { state: 'synced' });
        return;
      }
      if (isDenied(outcome.error)) return;
      try {
        stamp(identity ?? readConfigIdentity(env), {
          state: 'failed',
          failure: failureOf(outcome.error, store.PluginSyncError),
          retryAtMs: Date.now() + RETRY_AFTER_MS,
        });
      } catch {
        // The cooldown is best effort; the caller still reports the failure.
      }
    },
  };
}

function lineFor(error: unknown, syncError: SyncErrorClass | undefined): string {
  if (asAppError(error).details?.reason === PROCESS_LOCK_REASONS.timeout.reason) return LINES.busy;
  if (isDenied(error)) return LINES.denied;
  return LINES.failed(failureOf(error, syncError));
}

function failureOf(error: unknown, syncError: SyncErrorClass | undefined): PluginSyncFailure {
  return syncError && error instanceof syncError ? error.failure : 'install failed';
}

function isDenied(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== undefined && DENIED_CODES.has(code)) return true;
  }
  return false;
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
    typeof value.config !== 'string' ||
    (value.state !== 'synced' && typeof value.retryAtMs !== 'number') ||
    !['synced', 'attempt', 'failed'].includes(value.state as string)
  )
    return undefined;
  return value as SyncStamp;
}

function writeSyncStamp(env: NodeJS.ProcessEnv, stamp: SyncStamp): void {
  publishFileSync({
    destination: stampPath(env),
    contents: `${JSON.stringify(stamp)}\n`,
    mode: 0o600,
  });
}
