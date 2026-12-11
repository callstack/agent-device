import fs from 'node:fs';
import path from 'node:path';
import { PROCESS_LOCK_REASONS, readFileIdentity } from '@agent-device/host-kit/file';
import { AppError } from '@agent-device/kernel/errors';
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

/** A bare first-party row the core-release sync moves to `version`. */
export type SyncTarget = { name: string; version: string };

/** The bounded cause of a failed core-release sync. It never carries npm output. */
export type SyncFailure =
  | 'offline'
  | 'release unavailable'
  | 'validation failed'
  | 'install failed';

/** A publication's result; `config` names the file it wrote, when that file is still in place. */
export type SyncPublication =
  | { kind: 'published'; config?: string }
  | { kind: 'superseded' }
  | { kind: 'contended' };

/**
 * One config snapshot as the core-release sync's effects use it. Staging runs without the store
 * lock; only `publish` takes it, rechecks the config and writes it once.
 */
export type SyncSession = {
  /** The identity of the config file the snapshot was read from. */
  config: string | undefined;
  stale(core: string): Promise<SyncTarget[]>;
  stage(
    targets: readonly SyncTarget[],
  ): Promise<{ ok: true } | { ok: false; failure: SyncFailure }>;
  publish(lockTimeoutMs: number): Promise<SyncPublication>;
  discard(): void;
};

/** Opens a config snapshot for the core-release sync. Explicit commands use `transactSelection`. */
export function openSyncSession(env: NodeJS.ProcessEnv): SyncSession {
  const { home, configPath } = resolveStoreHome(env);
  const snapshot = readFileIdentity(configPath);
  const config = readPluginConfig(env);
  let stage: PluginStage | undefined;
  let staged: readonly SyncTarget[] = [];
  const session: SyncSession = {
    config: snapshot,
    stale: (core) => staleCoreTargets(home, config.plugins ?? {}, core),
    async stage(targets) {
      stage = createStage(home);
      staged = targets;
      const result = await stageCoreTargets(stage, targets, env).catch(
        () => ({ ok: false, failure: 'install failed' }) as const,
      );
      if (!result.ok) session.discard();
      return result;
    },
    async publish(lockTimeoutMs) {
      let release: () => Promise<void>;
      try {
        release = await acquireStoreLock(home, lockTimeoutMs);
      } catch (error) {
        session.discard();
        if (
          error instanceof AppError &&
          error.details?.reason === PROCESS_LOCK_REASONS.timeout.reason
        )
          return { kind: 'contended' };
        throw error;
      }
      try {
        // An explicit change or a hand edit since the snapshot wins; this stage is dropped.
        if (!stage || readFileIdentity(configPath) !== snapshot) {
          session.discard();
          return { kind: 'superseded' };
        }
        const selections = { ...config.plugins };
        for (const { name } of staged)
          selections[name] = { ...selections[name]!, installation: stage.installation };
        const contents = publishSelections(configPath, config, selections);
        stage = undefined;
        return { kind: 'published', ...publishedIdentity(configPath, contents) };
      } finally {
        await release().catch(() => {});
      }
    },
    discard() {
      if (stage) discardStage(stage, undefined);
      stage = undefined;
    },
  };
  return session;
}

/** The identity of the config this transaction wrote, unless another writer already replaced it. */
function publishedIdentity(configPath: string, contents: string): { config?: string } {
  try {
    const config = readFileIdentity(configPath);
    return config && fs.readFileSync(configPath, 'utf8') === contents ? { config } : {};
  } catch {
    return {};
  }
}

async function staleCoreTargets(
  home: string,
  selections: Record<string, PluginSelection>,
  core: string,
): Promise<SyncTarget[]> {
  const { DEVICE_ROUTER_VENDOR_PACKAGES, firstPartyPluginPackages, vettedPluginVersion } =
    await import('@agent-device/contracts/plugin-installation');
  // The router is never a selection itself: sync moves its vendors and never expands it.
  const managed = new Set([...firstPartyPluginPackages(), ...DEVICE_ROUTER_VENDOR_PACKAGES]);
  const targets: SyncTarget[] = [];
  for (const [name, selection] of Object.entries(selections)) {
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
    const version: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
    )?.version;
    return typeof version === 'string' ? version : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

const OFFLINE_NPM_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
]);

/** Stages every target as an exact direct dependency in one installation, then validates each. */
async function stageCoreTargets(
  stage: PluginStage,
  targets: readonly SyncTarget[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; failure: SyncFailure }> {
  fs.mkdirSync(stage.project, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(stage.project, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: Object.fromEntries(targets.map(({ name, version }) => [name, version])),
    }),
  );
  try {
    await installInProject(stage.project, env, undefined, true, true);
  } catch (error) {
    const code = readInstallNpmError(error)?.code;
    if (isMissingRelease(code)) return { ok: false, failure: 'release unavailable' };
    return {
      ok: false,
      failure: code && OFFLINE_NPM_CODES.has(code) ? 'offline' : 'install failed',
    };
  }
  try {
    const installed = await describeStagedPlugins(
      stage,
      targets.map(({ name }) => name),
    );
    if (installed.some(({ version }, index) => version !== targets[index]!.version))
      return { ok: false, failure: 'validation failed' };
    for (const installation of installed) installation.assertCompatibleHost();
  } catch {
    return { ok: false, failure: 'validation failed' };
  }
  return { ok: true };
}
