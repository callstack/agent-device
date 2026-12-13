import fs from 'node:fs';
import path from 'node:path';
import {
  acquireProcessLock,
  PROCESS_LOCK_REASONS,
  readFileIdentity,
  withProcessLock,
} from '@agent-device/host-kit/file';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { AppError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import {
  acquireStoreLock,
  createStage,
  describeStagedPlugins,
  discardStage,
  installationDirectory,
  installInProject,
  isMissingRelease,
  publishSelections,
  readInstallNpmError,
  readPluginConfig,
  resolveStoreHome,
  validatePluginSelection,
  type PluginSelection,
  type PluginStage,
} from './store.ts';

/** The bounded cause of a failed core-release sync. It never carries npm output. */
export type SyncFailure =
  | 'offline'
  | 'release unavailable'
  | 'validation failed'
  | 'install failed';

/** What one core-release sync did; `config` names the config file a record may be bound to. */
export type SyncResult =
  | { kind: 'current'; config?: string }
  | { kind: 'updated'; config?: string }
  | { kind: 'failed'; failure: SyncFailure; config?: string }
  | { kind: 'deferred'; reason: 'busy' | 'denied' | 'superseded' | 'canceled' };

type SyncTarget = { name: string; version: string };
type PluginConfig = ReturnType<typeof readPluginConfig>;

const SYNC_LOCK_WAIT_MS = 2_000;
const LAUNCH_LOCK_WAIT_MS = 180_000;
const DENIED_CODES: readonly unknown[] = ['EACCES', 'EPERM', 'EROFS'];
const OFFLINE_NPM_CODES: readonly unknown[] = [
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
];

/**
 * Moves the bare first-party rows of this host's plugin home to the releases of `core` in one
 * prepared batch. The plugin-sync lock is held from the recheck through the commit, so a cold
 * daemon launch never composes a half-made set. Every stale package stages in one installation
 * outside `plugins.lock`; that lock is held only to recheck the config and write it once,
 * replacing installation pointers. Unpublished work is discarded on every other outcome.
 */
export async function syncCoreRelease(
  env: NodeJS.ProcessEnv,
  core: string,
  options: { signal?: AbortSignal; onStaging: () => void },
): Promise<SyncResult> {
  let snapshot: string | undefined;
  let stage: PluginStage | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    const { home, configPath } = resolveStoreHome(env);
    snapshot = readFileIdentity(configPath);
    let config = readPluginConfig(env);
    let targets = await staleTargets(home, config, core);
    if (targets.length === 0) return current(snapshot);
    release = await acquireSyncLock(home, SYNC_LOCK_WAIT_MS, options.signal);
    // A sync that held the lock before may have committed: inspect what this lock now protects.
    if (readFileIdentity(configPath) !== snapshot) {
      snapshot = readFileIdentity(configPath);
      config = readPluginConfig(env);
      targets = await staleTargets(home, config, core);
      if (targets.length === 0) return current(snapshot);
    }
    options.onStaging();
    stage = createStage(home);
    const failure = await stageTargets(stage, targets, env, options.signal);
    if (failure) return { kind: 'failed', failure, ...bound(snapshot) };
    const published = await publishPointers(configPath, home, config, snapshot, stage, targets);
    if (published === 'superseded') return { kind: 'deferred', reason: 'superseded' };
    stage = undefined;
    return { kind: 'updated', ...bound(published) };
  } catch (error) {
    return resultForError(error, options.signal, snapshot);
  } finally {
    if (stage) discardStage(stage, undefined);
    await release?.().catch(() => {});
  }
}

/**
 * Holds this home's plugin-sync lock across a cold daemon launch, through readiness, so the launch
 * waits for an automatic sync in any process to commit or give up. A home without a config, or one
 * this user cannot write, has nothing to coordinate.
 */
export async function withPluginLaunchLock<T>(
  env: NodeJS.ProcessEnv,
  task: () => Promise<T>,
): Promise<T> {
  let home: string;
  try {
    const configPath = resolveUserConfigPath(env);
    if (!fs.existsSync(configPath)) return await task();
    home = fs.realpathSync(path.dirname(configPath));
    fs.accessSync(home, fs.constants.W_OK);
  } catch {
    return await task();
  }
  return await withProcessLock({ acquire: () => acquireSyncLock(home, LAUNCH_LOCK_WAIT_MS), task });
}

function acquireSyncLock(home: string, timeoutMs: number, signal?: AbortSignal) {
  return acquireProcessLock({
    lockDirPath: path.join(home, 'plugin-sync.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
    description: 'plugin core-release sync',
    timeoutMs,
    ...(signal ? { signal } : {}),
  });
}

const current = (config: string | undefined): SyncResult => ({ kind: 'current', ...bound(config) });
const bound = (config: string | undefined) => (config === undefined ? {} : { config });

function resultForError(error: unknown, signal: AbortSignal | undefined, snapshot?: string) {
  if (signal?.aborted) return { kind: 'deferred', reason: 'canceled' } as const;
  if (error instanceof AppError && error.details?.reason === PROCESS_LOCK_REASONS.timeout.reason)
    return { kind: 'deferred', reason: 'busy' } as const;
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause)
    if (DENIED_CODES.includes((cause as NodeJS.ErrnoException).code))
      return { kind: 'deferred', reason: 'denied' } as const;
  return { kind: 'failed', failure: 'install failed', ...bound(snapshot) } as const;
}

/** Under `plugins.lock`: the config is still the snapshot, and only installation pointers change. */
async function publishPointers(
  configPath: string,
  home: string,
  config: PluginConfig,
  snapshot: string | undefined,
  stage: PluginStage,
  targets: readonly SyncTarget[],
): Promise<string | undefined | 'superseded'> {
  const releaseStore = await acquireStoreLock(home, SYNC_LOCK_WAIT_MS);
  try {
    // An explicit change or a hand edit since the snapshot wins; this stage is dropped.
    if (readFileIdentity(configPath) !== snapshot) return 'superseded';
    const selections = { ...config.plugins };
    for (const { name } of targets)
      selections[name] = { ...selections[name]!, installation: stage.installation };
    const contents = publishSelections(configPath, config, selections);
    try {
      // Record only the file this transaction wrote, never one another writer already replaced.
      const published = readFileIdentity(configPath);
      return published && fs.readFileSync(configPath, 'utf8') === contents ? published : undefined;
    } catch {
      return undefined;
    }
  } finally {
    await releaseStore().catch(() => {});
  }
}

async function staleTargets(
  home: string,
  config: PluginConfig,
  core: string,
): Promise<SyncTarget[]> {
  const { DEVICE_ROUTER_VENDOR_PACKAGES, firstPartyPluginPackages, vettedPluginVersion } =
    await import('@agent-device/contracts/plugin-installation');
  // The router is never a selection itself: sync moves its vendors and never expands it.
  const managed = new Set([...firstPartyPluginPackages(), ...DEVICE_ROUTER_VENDOR_PACKAGES]);
  const targets: SyncTarget[] = [];
  for (const [name, selection] of Object.entries(config.plugins ?? {})) {
    const version = managed.has(name) ? vettedPluginVersion(name, core) : undefined;
    if (version === undefined || !followsCore(name, selection)) continue;
    if (readInstalledVersion(home, name, selection) !== version) targets.push({ name, version });
  }
  return targets;
}

/** A valid registry row with no selector of its own, nor one the router that staged it was given. */
function followsCore(name: string, selection: PluginSelection): boolean {
  try {
    validatePluginSelection(name, selection);
  } catch {
    return false;
  }
  return (
    selection.version === undefined &&
    selection.artifact === undefined &&
    selection.router?.version === undefined
  );
}

/** A missing or damaged manifest reads as no version; a denied read stops the sync. */
function readInstalledVersion(home: string, name: string, selection: PluginSelection) {
  const directory = installationDirectory(home, name, selection.installation);
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
    );
    return isRecord(manifest) && typeof manifest.version === 'string'
      ? manifest.version
      : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Stages every target as an exact direct dependency in one installation, then validates each. */
async function stageTargets(
  stage: PluginStage,
  targets: readonly SyncTarget[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<SyncFailure | undefined> {
  fs.mkdirSync(stage.project, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(stage.project, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: Object.fromEntries(targets.map(({ name, version }) => [name, version])),
    }),
  );
  try {
    await installInProject(stage.project, env, undefined, true, { signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    const code = readInstallNpmError(error)?.code;
    if (isMissingRelease(code)) return 'release unavailable';
    return OFFLINE_NPM_CODES.includes(code) ? 'offline' : 'install failed';
  }
  try {
    const installed = await describeStagedPlugins(
      stage,
      targets.map(({ name }) => name),
    );
    if (installed.some(({ version }, index) => version !== targets[index]!.version))
      return 'validation failed';
    for (const installation of installed) installation.assertCompatibleHost();
  } catch {
    return 'validation failed';
  }
  return undefined;
}
