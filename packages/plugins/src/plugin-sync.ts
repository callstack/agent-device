import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { writeStderrBestEffort } from '@agent-device/host-kit/stderr';
import { isRecord } from '@agent-device/kernel/record';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { SyncFailure, SyncResult } from './store-sync.ts';

const RETRY_AFTER_MS = 5 * 60_000;
const FAILURES: readonly unknown[] = [
  'offline',
  'release unavailable',
  'validation failed',
  'install failed',
] satisfies SyncFailure[];

/** What a plugin home last recorded for one core release and one config file. */
export type SyncStamp = SyncKey &
  ({ result: 'success' } | { result: 'failed'; failure: SyncFailure; expiresAt: number });

/** The running core's release and the identity of the config file it reads. */
export type SyncKey = { core: string; config: string };

/**
 * Whether a home needs inspecting. A record for this core and this config file that succeeded,
 * or failed less than five minutes ago, is a hit; anything else, including another core in either
 * direction or a replaced config, is inspected.
 */
export function decide(stamp: SyncStamp | undefined, key: SyncKey, now: number): 'hit' | 'inspect' {
  if (stamp?.core !== key.core || stamp.config !== key.config) return 'inspect';
  return stamp.result === 'success' || now < stamp.expiresAt ? 'hit' : 'inspect';
}

const CURRENT: SyncResult = { kind: 'current' };
const invocation = new AsyncLocalStorage<Map<string, Promise<SyncResult>>>();

/**
 * Runs `task` as one invocation: each plugin home is prepared at most once inside it, whichever
 * route or transport asks first, whatever host object it carries.
 */
export function withPluginPreparation<T>(task: () => Promise<T>): Promise<T> {
  return invocation.run(new Map(), task);
}

/**
 * Moves the installed bare first-party plugins of this host's plugin home to the releases of the
 * running core. Advisory: it never rejects, and it reports through bounded stderr lines only.
 */
export function prepareInstalledPlugins(
  host: Pick<HostEnvironment, 'env'>,
  options: { core?: string; signal?: AbortSignal; write?: (text: string) => void } = {},
): Promise<SyncResult> {
  let configPath: string;
  try {
    configPath = resolveUserConfigPath(host.env);
  } catch {
    // An unresolvable plugin home has nothing to prepare; the command reports it if it needs one.
    return Promise.resolve({ kind: 'deferred', reason: 'denied' });
  }
  const prepared = invocation.getStore();
  const existing = prepared?.get(configPath);
  if (existing) return existing;
  const write = options.write ?? writeStderrBestEffort;
  const say = (line: string | undefined) => {
    try {
      if (line) write(`${line}\n`);
    } catch {
      // A notice that cannot be written never ends the command.
    }
  };
  const preparation = reconcile(host.env, options, say).catch(() => CURRENT);
  prepared?.set(configPath, preparation);
  return preparation;
}

/**
 * Runs a cold daemon launch, holding this home's plugin-sync lock through readiness when a sync
 * could run: a published core whose record for this config file is not a hit. A synced home and a
 * source build launch at once, in parallel with other launches.
 */
export async function withPluginLaunchLock<T>(
  env: NodeJS.ProcessEnv,
  task: () => Promise<T>,
): Promise<T> {
  let check: SyncCheck;
  try {
    check = await checkHome(env);
  } catch {
    return await task();
  }
  if (check === 'hit') return await task();
  return await (await import('./store-sync.ts')).withPluginLaunchLock(env, task);
}

/**
 * Prepares a standalone daemon's plugins, then starts it under the plugin launch lock. An abort
 * during the preparation, such as the entry's SIGINT or SIGTERM, stops npm, discards the
 * unpublished stage and skips startup: the result is then undefined.
 */
export async function startStandaloneDaemon<T>(
  host: Pick<HostEnvironment, 'env'>,
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  await prepareInstalledPlugins(host, { signal });
  if (signal.aborted) return undefined;
  return await withPluginLaunchLock(host.env, start);
}

/** The observer the identity hook accepts, derived from the hook so no type import joins this closure. */
type RegisteredDarwinIdentityObserver = Parameters<
  typeof import('@agent-device/host-kit/process').bindDarwinIdentityObserver
>[0];

/**
 * Resolves the installed darwin-identity plugin's observer, or nothing: no selection, a malformed
 * config, an unreadable home, or a broken installation answers nothing, and every Darwin identity
 * read then answers from the process table and discloses its refusal. A selected plugin that fails
 * to load names itself and its error on one stderr line, so a broken install is never a silent
 * fall back. Resolution is pure — it carries no registration side effect, so contexts never
 * inherit each other's observers.
 */
export async function resolveDarwinIdentityReader(
  env: NodeJS.ProcessEnv,
): Promise<RegisteredDarwinIdentityObserver | undefined> {
  if (process.platform !== 'darwin') return undefined;
  try {
    const { installationDirectory, readPluginConfig, resolveStoreHome } =
      await import('./store.ts');
    // The name stays authoritative in contracts; reading it lazily keeps it out of this module's
    // eager closure, which dozens of entry points load.
    const { DARWIN_IDENTITY_PLUGIN_PACKAGE } =
      await import('@agent-device/contracts/plugin-installation');
    const home = resolveStoreHome(env).home;
    const installation =
      readPluginConfig(env).plugins?.[DARWIN_IDENTITY_PLUGIN_PACKAGE]?.installation;
    if (installation === undefined) return undefined;
    const directory = installationDirectory(home, DARWIN_IDENTITY_PLUGIN_PACKAGE, installation);
    return await loadSelectedIdentityObserver(directory, DARWIN_IDENTITY_PLUGIN_PACKAGE);
  } catch {
    return undefined;
  }
}

/** Loads the selected plugin's observer; a failure names the plugin and its error, then answers nothing. */
async function loadSelectedIdentityObserver(
  directory: string,
  packageName: string,
): Promise<RegisteredDarwinIdentityObserver | undefined> {
  try {
    const { discoverPluginEntry } = await import('./discovery.ts');
    const plugin: {
      default(options?: unknown): {
        contributes: readonly [
          { kind: string; createObserver(): RegisteredDarwinIdentityObserver },
        ];
      };
    } = await import(pathToFileURL(discoverPluginEntry(directory)).href);
    const contribution = plugin
      .default(undefined)
      .contributes.find((entry) => entry.kind === 'darwin-identity');
    return contribution?.createObserver();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderrBestEffort(
      `The ${packageName} plugin could not load its identity reader (${message}); identity reads answer from the process table.\n`,
    );
    return undefined;
  }
}

/** Binds the resolved observer into the current CLI invocation's scope; outside one, nothing binds. */
export async function bindDarwinIdentityReader(env: NodeJS.ProcessEnv): Promise<void> {
  const { bindDarwinIdentityObserver } = await import('@agent-device/host-kit/process');
  bindDarwinIdentityObserver(await resolveDarwinIdentityReader(env));
}

/** Binds the resolved observer for the lifetime of the process that owns it: the daemon, the MCP server or the SDK client. */
export async function bindDaemonIdentityReader(env: NodeJS.ProcessEnv): Promise<void> {
  const { bindDaemonIdentityObserver } = await import('@agent-device/host-kit/process');
  bindDaemonIdentityObserver(await resolveDarwinIdentityReader(env));
}

type SyncCheck = 'hit' | { core: string };

/** A hit costs one config stat and one record read; the file and version modules load lazily. */
async function checkHome(env: NodeJS.ProcessEnv, core?: string): Promise<SyncCheck> {
  const [{ firstPartyPluginVersion }, { readFileIdentity }, { readVersion }] = await Promise.all([
    import('@agent-device/contracts/plugin-installation'),
    import('@agent-device/host-kit/file'),
    import('@agent-device/host-kit/version'),
  ]);
  const release = core ?? readVersion();
  if (firstPartyPluginVersion(release) === undefined) return 'hit';
  const config = readFileIdentity(resolveUserConfigPath(env));
  if (config === undefined) return 'hit';
  return decide(readSyncStamp(env), { core: release, config }, Date.now()) === 'hit'
    ? 'hit'
    : { core: release };
}

async function reconcile(
  env: NodeJS.ProcessEnv,
  options: { core?: string; signal?: AbortSignal },
  say: (line: string | undefined) => void,
): Promise<SyncResult> {
  let check: SyncCheck;
  try {
    check = await checkHome(env, options.core);
  } catch {
    say(DENIED_LINE);
    return { kind: 'deferred', reason: 'denied' };
  }
  if (check === 'hit') return CURRENT;
  const { core } = check;
  const { syncCoreRelease } = await import('./store-sync.ts');
  const result = await syncCoreRelease(env, core, {
    ...(options.signal ? { signal: options.signal } : {}),
    onStaging: () => say(`Updating installed first-party plugins for agent-device ${core}.`),
  });
  try {
    await record(env, core, result);
  } catch {
    // Records are best effort: a missing one only repeats the inspection on next use.
  }
  say(lineFor(result));
  return result;
}

async function record(env: NodeJS.ProcessEnv, core: string, result: SyncResult): Promise<void> {
  if (result.kind === 'deferred' || result.config === undefined) return;
  const stamp: SyncStamp =
    result.kind === 'failed'
      ? {
          core,
          config: result.config,
          result: 'failed',
          failure: result.failure,
          expiresAt: Date.now() + RETRY_AFTER_MS,
        }
      : { core, config: result.config, result: 'success' };
  const { publishFileSync } = await import('@agent-device/host-kit/file');
  publishFileSync({
    destination: stampPath(env),
    contents: `${JSON.stringify(stamp)}\n`,
    mode: 0o600,
  });
}

const DENIED_LINE = 'Cannot access the plugin home for synchronization. Check its permissions.';

function lineFor(result: SyncResult): string | undefined {
  if (result.kind === 'failed')
    return `Plugin update failed (${result.failure}). Retrying on first use after five minutes.`;
  if (result.kind !== 'deferred') return undefined;
  if (result.reason === 'busy')
    return 'Plugin update in progress. Continuing with the installed plugins.';
  // A config edit made while npm ran wins silently, and a canceled caller is already leaving.
  return result.reason === 'denied' ? DENIED_LINE : undefined;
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
