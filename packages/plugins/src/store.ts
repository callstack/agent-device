import { PLUGIN_REASONS } from './contract.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '@agent-device/kernel/record';
import { canonicalJson } from '@agent-device/kernel/collections';
import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import { runCmd } from '@agent-device/host-kit/command';
import {
  PROCESS_LOCK_REASONS,
  acquireProcessLock,
  admitPrivateRoot,
  publishFileSync,
  withProcessLock,
} from '@agent-device/host-kit/file';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import type { PluginCandidate } from './registry.ts';
import type { PluggedClaim } from './validate.ts';
import type { PluginSyncFailure } from './plugin-sync.ts';

/** The `error.details.reason` values the plugin store publishes for its own selection and artifact refusals. */
const PLUGIN_STORE_REASONS = {
  // An install selects a plugin already installed.
  alreadyInstalled: { reason: 'plugin_already_installed' },
  // The plugin archive changed during installation.
  artifactIntegrityMismatch: { reason: 'artifact_integrity_mismatch' },
  // Updating a local artifact requires removing the existing installation first.
  artifactUpdateRequiresRemove: { reason: 'artifact_update_requires_remove' },
  // The plugin install and its staging cleanup both failed.
  cleanupFailed: { reason: 'plugin_cleanup_failed' },
  // The daemon retains a plugin selection that changed on disk.
  daemonPluginSetStale: { reason: 'daemon-plugin-set-stale' },
  // A source build or an unknown core version requires an explicit selector.
  versionUnresolved: { reason: 'plugin_version_unresolved' },
  // npm could not resolve the matched release or one of its dependencies.
  versionResolutionFailed: { reason: 'plugin_version_resolution_failed' },
  // The plugin home or its plugins directory is a link, open to other users, or owned by another user.
  homeNotPrivate: { reason: 'plugin_home_not_private' },
  // npm is configured with a registry that does not use https.
  insecureRegistry: { reason: 'plugin_registry_insecure' },
  // The install lockfile names a source outside the configured registries or without a SHA-512 integrity.
  sourceUnverified: { reason: 'plugin_source_unverified' },
  // The plugin configuration changed while the installation ran.
  configChanged: { reason: 'plugin_config_changed' },
} as const satisfies ReasonTable<'plugins'>;
export type PluginSelection = {
  installation: string;
  version?: string;
  options?: Record<string, unknown>;
  artifact?: { integrity: string; version: string };
};
type PluginConfig = Record<string, unknown> & { plugins?: Record<string, PluginSelection> };

function readPluginConfig(env: NodeJS.ProcessEnv): PluginConfig {
  const configPath = resolveUserConfigPath(env);
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as PluginConfig;
    if (!isRecord(config) || (config.plugins !== undefined && !isRecord(config.plugins)))
      throw new AppError('INVALID_ARGS', 'Plugin config must contain an object');
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (error instanceof SyntaxError)
      throw new AppError('INVALID_ARGS', `Invalid plugin JSON: ${configPath}`, {}, error);
    throw error;
  }
}

function validatePluginSelection(name: string, selection: PluginSelection): void {
  if (
    !isPackageName(name) ||
    !isRecord(selection) ||
    typeof selection.installation !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(selection.installation) ||
    (selection.version !== undefined && !isVersionSelector(selection.version)) ||
    (selection.options !== undefined && !isRecord(selection.options)) ||
    (selection.artifact !== undefined &&
      (!isRecord(selection.artifact) ||
        typeof selection.artifact.integrity !== 'string' ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(selection.artifact.integrity) ||
        !isExactVersion(selection.artifact.version)))
  ) {
    throw new AppError('INVALID_ARGS', `Invalid plugin selection: ${name}`);
  }
}

/** Read the selection policy for a repair command without loading plugin code. */
export function readRegistryPluginSelection(
  env: NodeJS.ProcessEnv,
  name: string,
): Readonly<Pick<PluginSelection, 'version'>> | undefined {
  try {
    const selection = readPluginConfig(env).plugins?.[name];
    if (!selection) return undefined;
    validatePluginSelection(name, selection);
    return selection.artifact === undefined ? { version: selection.version } : undefined;
  } catch {
    return undefined;
  }
}

function selectionStamp(selection: PluginSelection | undefined): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(selection ?? null))
    .digest('hex');
}

/** Checks a daemon's fixed store selection without importing or replacing executable code. */
export function createPluginSelectionGuard(
  candidates: readonly PluginCandidate[],
  env: NodeJS.ProcessEnv,
): (packageName: string) => void {
  const selected = new Map(
    candidates.flatMap((candidate) =>
      candidate.package ? [[candidate.package, candidate.selectionStamp] as const] : [],
    ),
  );
  return (packageName) => {
    let current: PluginSelection | undefined;
    try {
      current = readPluginConfig(env).plugins?.[packageName];
      if (current !== undefined) validatePluginSelection(packageName, current);
    } catch (error) {
      throw new AppError(
        'INVALID_ARGS',
        'Cannot read the selected plugin configuration',
        {
          reason: PLUGIN_REASONS.invalidPlugin.reason,
          package: packageName,
          hint: 'Repair the plugin configuration on the daemon host, then restart it after finishing your sessions.',
        },
        error,
      );
    }
    if ((selected.get(packageName) ?? selectionStamp(undefined)) !== selectionStamp(current))
      throw new AppError('INVALID_ARGS', 'The running daemon retains an older plugin set.', {
        reason: PLUGIN_STORE_REASONS.daemonPluginSetStale.reason,
        package: packageName,
        hint: 'Finish your sessions and restart the daemon on its host, then retry the original invocation with all its arguments.',
      });
  };
}

function storeHome(env: NodeJS.ProcessEnv): string {
  return path.dirname(resolveUserConfigPath(env));
}

function installationDirectory(home: string, name: string, installation: string): string {
  return path.join(home, 'plugins', installation, 'node_modules', name);
}

function isPackageName(value: string): boolean {
  return /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value);
}

function isVersionSelector(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[a-zA-Z0-9*^~<>=| .+-]+$/.test(value) && value.trim().length > 0
  );
}

function isExactVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      value,
    );
  if (!match) return false;
  return match[4]?.split('.').every((identifier) => !/^0\d+$/.test(identifier)) ?? true;
}

type StoreInstallation = {
  name: string;
  version: string;
  directory: string;
  selection: PluginSelection;
  entry: string;
  assertCompatibleHost(): void;
  declaredClaims: readonly PluggedClaim[];
};

async function describeInstallation(
  name: string,
  directory: string,
  selection: PluginSelection,
): Promise<StoreInstallation> {
  const { assertNodeFloor, discoverPluginEntry, readAgentDeviceClaims, readPackageJson } =
    await import('./discovery.ts');
  const packageJson = readPackageJson(directory);
  if (packageJson.name !== name)
    throw new AppError('INVALID_ARGS', `Plugin package identity mismatch: ${name}`);
  const version = typeof packageJson.version === 'string' ? packageJson.version : undefined;
  if (version === undefined) {
    throw new AppError('INVALID_ARGS', `Plugin package has no version: ${name}`, {
      reason: PLUGIN_REASONS.invalidPlugin.reason,
    });
  }
  if (
    selection.artifact &&
    (version !== selection.artifact.version ||
      !isRecord(packageJson.exports) ||
      !Object.hasOwn(packageJson.exports, './agent-device'))
  )
    throw new AppError('INVALID_ARGS', `Invalid artifact plugin metadata: ${name}`, {
      reason: PLUGIN_REASONS.invalidPlugin.reason,
    });
  // Record the declared claims before checking the Node floor or importing the factory.
  const entry = discoverPluginEntry(directory);
  const declaredClaims = readAgentDeviceClaims(packageJson);
  return {
    name,
    version,
    directory,
    selection,
    declaredClaims,
    entry,
    assertCompatibleHost: () => assertNodeFloor(packageJson),
  };
}

async function readInstallation(home: string, name: string, selection: PluginSelection) {
  validatePluginSelection(name, selection);
  return describeInstallation(
    name,
    installationDirectory(home, name, selection.installation),
    selection,
  );
}

async function loadInstallation({
  name,
  entry,
  assertCompatibleHost,
  selection,
}: StoreInstallation) {
  assertCompatibleHost();
  const module = await import(pathToFileURL(entry).href);
  if (typeof module.default !== 'function')
    throw new AppError('INVALID_ARGS', `Plugin must export a default factory: ${name}`, {
      reason: PLUGIN_REASONS.invalidPlugin.reason,
    });
  return await module.default(selection.options);
}

/**
 * The store's contribution to the provider registry, in package-name order. Nothing here runs
 * plugin code: a selection or package that cannot be read becomes a candidate that fails when
 * loaded, so one damaged installation never hides the others. A store package's static claims are
 * read from its metadata before import and reserved when the registry reaches it, so a duplicate is
 * settled by first claim even when the winning package never loads.
 */
export async function storePluginCandidates(env: NodeJS.ProcessEnv): Promise<PluginCandidate[]> {
  return (await readPluginSnapshot(env)).candidates;
}

async function readPluginSnapshot(env: NodeJS.ProcessEnv): Promise<{
  candidates: PluginCandidate[];
  selections: Record<string, PluginSelection>;
}> {
  const home = storeHome(env);
  let selections: [string, PluginSelection][];
  try {
    selections = Object.entries(readPluginConfig(env).plugins ?? {});
  } catch (error) {
    return { candidates: [{ source: 'store', load: () => Promise.reject(error) }], selections: {} };
  }
  const ordered = selections.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const candidates = await Promise.all(
    ordered.map(async ([name, selection]): Promise<PluginCandidate> => {
      try {
        const installation = await readInstallation(home, name, selection);
        return {
          source: 'store',
          package: name,
          selectionStamp: selectionStamp(selection),
          version: installation.version,
          declaredClaims: installation.declaredClaims,
          ...(selection.options ? { hostOptions: selection.options } : {}),
          load: () => loadInstallation(installation),
        };
      } catch (error) {
        return {
          source: 'store',
          package: name,
          selectionStamp: selectionStamp(selection),
          ...(await readSelectionVersion(home, name, selection)),
          load: () => Promise.reject(error),
        };
      }
    }),
  );
  return { candidates, selections: Object.fromEntries(ordered) };
}

// Only a selection that passed validation names a directory this process may read.
async function readSelectionVersion(
  home: string,
  name: string,
  selection: PluginSelection,
): Promise<{ version?: string }> {
  try {
    validatePluginSelection(name, selection);
    const { readPackageJson } = await import('./discovery.ts');
    const version = readPackageJson(
      installationDirectory(home, name, selection.installation),
    ).version;
    return typeof version === 'string' ? { version } : {};
  } catch {
    return {};
  }
}

export async function listPlugins(env: NodeJS.ProcessEnv, builtinProviders: readonly string[]) {
  const { claimProviderIds, resolveProviderPlugins } = await import('./registry.ts');
  const { candidates, selections } = await readPluginSnapshot(env);
  const resolved = await resolveProviderPlugins([
    ...claimProviderIds(builtinProviders),
    ...candidates,
  ]);
  return resolved.inventory().map((entry) => ({
    name: entry.package,
    ...(entry.package && selections[entry.package]?.artifact
      ? {
          installation: selections[entry.package]!.installation,
          integrity: selections[entry.package]!.artifact!.integrity,
        }
      : {}),
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
    ...(entry.backend !== undefined ? { backend: entry.backend } : {}),
    ...(entry.platform !== undefined ? { platform: entry.platform } : {}),
    ...(entry.appleOs !== undefined ? { appleOs: entry.appleOs } : {}),
    compatible: entry.state === 'active',
    ...(entry.error ? { error: entry.error } : {}),
  }));
}

type PluginAction = 'add' | 'update' | 'remove';

function parsePluginRequest(action: PluginAction, input: string) {
  if (action === 'remove') return { name: input, version: undefined };
  const match =
    /^(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)(?:@(.+))?$/.exec(input);
  if (!match || !match[1] || (match[2] !== undefined && !isVersionSelector(match[2]))) {
    throw new AppError(
      'INVALID_ARGS',
      'Expected an npm package name, optionally followed by @version or @tag',
    );
  }
  if (action === 'update' && match[2] !== undefined)
    throw new AppError('INVALID_ARGS', 'update accepts a package name without a version');
  return { name: match[1], version: match[2] };
}

/**
 * Runs one npm install into a fresh stage under the store's install policy: a trimmed environment,
 * no lifecycle scripts, log or timing files, certificate checks, https registries only, and a
 * lockfile whose every source is a configured registry origin with a SHA-512 integrity.
 */
async function installInProject(
  project: string,
  env: NodeJS.ProcessEnv,
  options: { artifact?: string; reportJson?: boolean } = {},
) {
  const installEnv = registryInstallEnv(env);
  const npmPolicy = ['--global=false', '--prefix', project, '--logs-max=0', '--timing=false'];
  const origins = await readRegistryOrigins(project, installEnv, npmPolicy);
  await runCmd(
    'npm',
    [
      'install',
      ...npmPolicy,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--workspaces=false',
      '--package-lock=true',
      '--strict-ssl=true',
      ...(options.reportJson ? ['--json'] : []),
      ...(options.artifact ? ['--', options.artifact] : []),
    ],
    { cwd: project, env: installEnv, timeoutMs: 120_000 },
  );
  assertLockfileSources(project, origins, options.artifact);
}

// npm reads these to reach the registry; cloud credentials and other agent-device settings stay out.
const INSTALL_ENV_NAMES = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'COMSPEC',
  'TMPDIR',
  'TMP',
  'TEMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

function registryInstallEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase();
    if (value !== undefined && (INSTALL_ENV_NAMES.has(name) || name.startsWith('NPM_CONFIG_')))
      scoped[key] = value;
  }
  return scoped;
}

/** The origins of every registry npm would use, default and scoped, read from its effective config. */
async function readRegistryOrigins(
  project: string,
  env: NodeJS.ProcessEnv,
  npmPolicy: readonly string[],
): Promise<Set<string>> {
  const { stdout } = await runCmd('npm', ['config', 'list', '--json', ...npmPolicy], {
    cwd: project,
    env,
    timeoutMs: 30_000,
  });
  const config: unknown = JSON.parse(stdout);
  const registries = isRecord(config)
    ? Object.entries(config).filter(([key]) => key === 'registry' || key.endsWith(':registry'))
    : [];
  const origins = new Set<string>();
  for (const [, registry] of registries) {
    const url =
      typeof registry === 'string' && URL.canParse(registry) ? new URL(registry) : undefined;
    if (url?.protocol !== 'https:')
      throw new AppError(
        'INVALID_ARGS',
        'npm is configured with a registry that does not use https',
        {
          reason: PLUGIN_STORE_REASONS.insecureRegistry.reason,
          hint: 'Configure npm with https registries, then retry.',
        },
      );
    origins.add(url.origin);
  }
  if (origins.size === 0)
    throw new AppError('INVALID_ARGS', 'npm reported no registry', {
      reason: PLUGIN_STORE_REASONS.insecureRegistry.reason,
    });
  return origins;
}

const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * Every package the install recorded came from a configured registry origin with a SHA-512
 * integrity. A bundled package travels inside its verified parent, and a local artifact is the
 * caller's own file.
 */
function assertLockfileSources(project: string, origins: Set<string>, artifact?: string): void {
  const lock: unknown = JSON.parse(
    fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8'),
  );
  const packages = isRecord(lock) && isRecord(lock.packages) ? lock.packages : {};
  const local = artifact === undefined ? undefined : `file:${path.relative(project, artifact)}`;
  for (const [key, entry] of Object.entries(packages)) {
    if (key === '' || (isRecord(entry) && entry.inBundle === true)) continue;
    if (isRecord(entry) && local !== undefined && entry.resolved === local) continue;
    const resolved =
      isRecord(entry) && typeof entry.resolved === 'string' && URL.canParse(entry.resolved)
        ? new URL(entry.resolved)
        : undefined;
    const integrity = isRecord(entry) && typeof entry.integrity === 'string' ? entry.integrity : '';
    if (
      resolved?.protocol !== 'https:' ||
      !origins.has(resolved.origin) ||
      !integrity.split(/\s+/).some((token) => SHA512_SRI.test(token))
    )
      throw new AppError(
        'INVALID_ARGS',
        'The plugin install recorded an unverified package source',
        {
          reason: PLUGIN_STORE_REASONS.sourceUnverified.reason,
          package: key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length),
        },
      );
  }
}

type PluginStage = { home: string; installation: string; project: string };
type SelectionMutation<T> =
  | {
      kind: 'install';
      apply: (selections: Record<string, PluginSelection>, stage: PluginStage) => Promise<T>;
    }
  | { kind: 'remove'; apply: (selections: Record<string, PluginSelection>) => Promise<T> };

type TransactionOptions = {
  /** How long to wait for another writer; the lock's default otherwise. */
  lockTimeoutMs?: number;
  /** Runs under the lock after the commit, or after a failed stage was discarded. */
  settle?: (failure: { error: unknown } | undefined) => void;
};

/**
 * Applies one selection change under `plugins.lock`. A mutation that leaves the selections as they
 * were publishes nothing.
 */
async function transactSelection<T>(
  env: NodeJS.ProcessEnv,
  mutation: SelectionMutation<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const configPath = resolveUserConfigPath(env);
  const home = admitPluginHome(path.dirname(configPath));
  return withProcessLock({
    acquire: () =>
      acquireProcessLock({
        lockDirPath: path.join(home, 'plugins.lock'),
        owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
        description: 'plugin installation',
        ...(options.lockTimeoutMs === undefined ? {} : { timeoutMs: options.lockTimeoutMs }),
      }),
    task: async () => {
      let stage: PluginStage | undefined;
      let result: T;
      try {
        const identity = readConfigIdentity(configPath);
        const config = readPluginConfig(env);
        const selections = { ...config.plugins };
        const unchanged = canonicalJson(selections);
        if (mutation.kind === 'install') {
          const installation = crypto.randomUUID();
          stage = { home, installation, project: path.join(home, 'plugins', installation) };
          result = await mutation.apply(selections, stage);
        } else {
          result = await mutation.apply(selections);
        }
        if (canonicalJson(selections) !== unchanged) {
          // A hand edit made while npm ran is kept: the unpublished stage is discarded instead.
          if (readConfigIdentity(configPath) !== identity)
            throw new AppError(
              'COMMAND_FAILED',
              'The plugin configuration changed during installation',
              {
                reason: PLUGIN_STORE_REASONS.configChanged.reason,
                hint: 'Retry the plugin command.',
              },
            );
          publishFileSync({
            destination: configPath,
            contents: `${JSON.stringify({ ...config, plugins: selections }, null, 2)}\n`,
            mode: 0o600,
          });
        }
      } catch (error) {
        const failure = stage ? discardStage(stage, error) : error;
        options.settle?.({ error: failure });
        throw failure;
      }
      // A committed stage stays even when the settle record fails.
      options.settle?.(undefined);
      return result;
    },
  });
}

function readConfigIdentity(configPath: string): string | undefined {
  const stat = fs.statSync(configPath, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`;
}

/**
 * Admits the plugin home, and its `plugins` directory when present, as private directories this
 * user owns before the store changes. On Windows only the home is created.
 */
function admitPluginHome(directory: string): string {
  const root = path.resolve(directory);
  if (process.platform === 'win32') {
    fs.mkdirSync(root, { recursive: true });
    return fs.realpathSync(root);
  }
  const admission = admitPrivateRoot({
    rootPath: root,
    mode: 'establish',
    managedDirs: ['plugins'],
  });
  if (admission.status === 'refused') throw homeNotPrivate(admission.component);
  return fs.realpathSync(root);
}

function homeNotPrivate(component: string): AppError {
  return new AppError('INVALID_ARGS', 'The plugin home must be a private directory you own', {
    reason: PLUGIN_STORE_REASONS.homeNotPrivate.reason,
    component,
    hint: `Make ${component} a directory owned by you that other users cannot write, then retry.`,
  });
}

/**
 * Creates the stage's project directory itself, never one that exists or sits behind a link. The
 * `plugins` directory is created on first use and must be a real directory this user owns.
 */
function createStageProject(project: string): void {
  const plugins = path.dirname(project);
  try {
    fs.mkdirSync(plugins, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(plugins);
  if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid()))
    throw homeNotPrivate(plugins);
  fs.mkdirSync(project, { mode: 0o700 });
}

function discardStage(stage: PluginStage, error: unknown): unknown {
  try {
    fs.rmSync(stage.project, { recursive: true, force: true });
    return error;
  } catch (cleanupError) {
    return new AppError(
      'COMMAND_FAILED',
      'Plugin installation and staging cleanup failed',
      {
        reason: PLUGIN_STORE_REASONS.cleanupFailed.reason,
        installationError: normalizeError(error),
        cleanupError: normalizeError(cleanupError),
      },
      error,
    );
  }
}

async function stagePlugin(
  stage: PluginStage,
  name: string,
  requested: string | undefined,
  env: NodeJS.ProcessEnv,
  expectedVersion?: string,
  coreVersion = '0.0.0',
) {
  createStageProject(stage.project);
  fs.writeFileSync(
    path.join(stage.project, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { [name]: expectedVersion ?? requested ?? 'latest' },
    }),
  );
  try {
    await installInProject(stage.project, env, { reportJson: expectedVersion !== undefined });
  } catch (error) {
    if (!expectedVersion) throw error;
    throw await pinnedInstallFailure(error, name, expectedVersion, coreVersion);
  }
  const directory = installationDirectory(stage.home, name, stage.installation);
  const installation = await describeInstallation(name, directory, {
    installation: stage.installation,
  }).catch(async (error: unknown) => {
    throw await nameResolvedRelease(error, name, directory);
  });
  if (expectedVersion && installation.version !== expectedVersion)
    throw new AppError(
      'INVALID_ARGS',
      `Expected ${name}@${expectedVersion}, installed ${installation.version}.`,
    );
  installation.assertCompatibleHost();
}

/** A failed install of the release the core pinned, with guidance for a release npm lacks. */
async function pinnedInstallFailure(
  error: unknown,
  name: string,
  expectedVersion: string,
  coreVersion: string,
): Promise<AppError> {
  const failure = normalizeError(error);
  const npmError = readNpmError(failure.details?.stdout) ?? readNpmError(failure.details?.stderr);
  const npmCode = npmError?.code;
  const unavailable = npmCode === 'ETARGET' || npmCode === 'E404';
  // Only a missing target that npm names as the pinned release is this plugin's own; any other is a
  // dependency of it.
  const unpublished =
    npmCode === 'ETARGET' &&
    npmError?.summary?.trim().replace(/\.$/, '').endsWith(` ${name}@${expectedVersion}`) === true;
  return new AppError(
    failure.code,
    unpublished
      ? `${name}@${expectedVersion}, the release that matches this agent-device, is not published.`
      : `Could not install ${name}@${expectedVersion}: ${failure.message}`,
    {
      ...failure.details,
      ...(unavailable
        ? {
            reason: PLUGIN_STORE_REASONS.versionResolutionFailed.reason,
            hint: unpublished
              ? await unpublishedReleaseHint(name, coreVersion)
              : 'Check whether this release and its dependencies are available in your npm registry. Use an explicit selector to choose another release.',
          }
        : {}),
      package: name,
      version: expectedVersion,
    },
    error,
  );
}

/** A first-party plugin that npm lacks at the core's version ships in a later core release. */
async function unpublishedReleaseHint(name: string, coreVersion: string): Promise<string> {
  const { coreUpdateCommand } = await import('@agent-device/contracts/plugin-installation');
  return `Update agent-device with ${coreUpdateCommand(coreVersion)}, then run agent-device plugins add ${name} again. To keep this agent-device, pass an explicit plugin version or tag.`;
}

/** An installed package that is not a usable plugin names the release npm resolved. */
async function nameResolvedRelease(
  error: unknown,
  name: string,
  directory: string,
): Promise<unknown> {
  if (
    !(error instanceof AppError) ||
    error.details?.reason !== PLUGIN_REASONS.incompatiblePlugin.reason
  )
    return error;
  const { readPackageJson } = await import('./discovery.ts');
  let version: unknown;
  try {
    version = readPackageJson(directory).version;
  } catch {
    return error;
  }
  if (typeof version !== 'string') return error;
  return new AppError(
    error.code,
    `${name}@${version} was resolved: ${error.message}`,
    { ...error.details, package: name, version },
    error,
  );
}

function readNpmError(output: unknown): { code: string; summary?: string } | undefined {
  if (typeof output !== 'string') return undefined;
  try {
    const error: unknown = JSON.parse(output)?.error;
    if (!isRecord(error) || typeof error.code !== 'string') return undefined;
    return typeof error.summary === 'string'
      ? { code: error.code, summary: error.summary }
      : { code: error.code };
  } catch {
    return undefined;
  }
}

async function managedPluginVersion(
  name: string,
  coreVersion: string,
): Promise<string | undefined> {
  const { firstPartyPluginPackages, firstPartyPluginVersion, pluginInstallCommand } =
    await import('@agent-device/contracts/plugin-installation');
  if (!firstPartyPluginPackages().includes(name)) return undefined;
  const version = firstPartyPluginVersion(coreVersion);
  if (version) return version;

  const command = pluginInstallCommand({ package: name }, coreVersion);
  throw new AppError(
    'INVALID_ARGS',
    `Choose a release for ${name} when using agent-device ${coreVersion}.`,
    {
      reason: PLUGIN_STORE_REASONS.versionUnresolved.reason,
      package: name,
      coreVersion,
      hint: command.endsWith(` ${name}`)
        ? 'Use an explicit package version, tag, or local .tgz.'
        : `Run ${command}, or install a local .tgz.`,
    },
  );
}

/**
 * Installs, updates or removes one plugin selection. Install checks the staged package's identity
 * and version and resolves its entry to a readable file; the factory first runs when the daemon next
 * composes its plugins. A provider-id clash with another plugin or a built-in is the registry's to
 * settle then, by first claim.
 */
export async function changePlugin(
  action: PluginAction,
  input: string,
  env: NodeJS.ProcessEnv,
  coreVersion = '0.0.0',
): Promise<void> {
  const { name, version } = parsePluginRequest(action, input);
  if (action === 'remove') {
    await transactSelection(env, {
      kind: 'remove',
      apply: async (selections) => {
        if (!Object.hasOwn(selections, name))
          throw new AppError('INVALID_ARGS', `Plugin is not installed: ${name}`);
        delete selections[name];
      },
    });
    return;
  }
  await transactSelection(env, {
    kind: 'install',
    apply: async (selections, stage) => {
      const previous = Object.hasOwn(selections, name) ? selections[name] : undefined;
      if (action === 'update' && !Object.hasOwn(selections, name))
        throw new AppError('INVALID_ARGS', `Plugin is not installed: ${name}`);
      if (previous?.artifact)
        throw new AppError(
          'INVALID_ARGS',
          `Artifact plugin cannot be updated from the registry: ${name}`,
          { reason: PLUGIN_STORE_REASONS.artifactUpdateRequiresRemove.reason },
        );
      const requested =
        action === 'update' && isVersionSelector(previous?.version) ? previous.version : version;
      const defaultVersion =
        requested === undefined ? await managedPluginVersion(name, coreVersion) : undefined;
      await stagePlugin(stage, name, requested, env, defaultVersion, coreVersion);
      selections[name] = {
        installation: stage.installation,
        version: requested,
        ...(isRecord(previous?.options) ? { options: previous.options } : {}),
      };
    },
  });
}

/** Install immutable local package bytes through the managed store. */
export async function addPluginArtifact(
  input: string,
  host: { env: Record<string, string | undefined>; cwd: string },
): Promise<{ name: string; version: string; installation: string; integrity: string }> {
  if (!input.endsWith('.tgz') || !path.isAbsolute(host.cwd))
    throw new AppError('INVALID_ARGS', 'Expected a local .tgz path and an absolute host cwd');
  const bytes = fs.readFileSync(path.resolve(host.cwd, input));
  const integrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
  return transactSelection(host.env, {
    kind: 'install',
    apply: async (selections, { home, installation, project }) => {
      createStageProject(project);
      const artifact = path.join(project, 'artifact.tgz');
      fs.writeFileSync(artifact, bytes, { mode: 0o600, flag: 'wx' });
      fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ private: true }));
      await installInProject(project, host.env, { artifact });
      const lock = JSON.parse(fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8'));
      const names = Object.keys(lock.packages?.['']?.dependencies ?? {});
      if (names.length !== 1 || !isPackageName(names[0]!))
        throw new AppError('INVALID_ARGS', 'Artifact has an invalid package name', {
          reason: PLUGIN_REASONS.invalidPlugin.reason,
        });
      const name = names[0]!;
      if (lock.packages?.[`node_modules/${name}`]?.integrity !== integrity)
        throw new AppError('INVALID_ARGS', 'Artifact contents changed during installation', {
          reason: PLUGIN_STORE_REASONS.artifactIntegrityMismatch.reason,
        });
      const directory = installationDirectory(home, name, installation);
      const actualDirectory = assertInside(
        project,
        directory,
        'Artifact package escaped its installation',
      );
      assertInside(
        actualDirectory,
        path.join(directory, 'package.json'),
        'Artifact manifest escaped its package',
      );
      const { readPackageJson } = await import('./discovery.ts');
      const manifest = readPackageJson(directory);
      if (manifest.name !== name || !isExactVersion(manifest.version))
        throw new AppError('INVALID_ARGS', `Invalid artifact package identity: ${name}`, {
          reason: PLUGIN_REASONS.invalidPlugin.reason,
        });
      const selection: PluginSelection = {
        installation,
        artifact: { integrity, version: manifest.version },
      };
      const described = await describeInstallation(name, directory, selection);
      described.assertCompatibleHost();
      if (Object.hasOwn(selections, name))
        throw new AppError('INVALID_ARGS', `Plugin is already installed: ${name}`, {
          reason: PLUGIN_STORE_REASONS.alreadyInstalled.reason,
        });
      selections[name] = selection;
      return { name, version: manifest.version, installation, integrity };
    },
  });
}

function assertInside(root: string, entry: string, message: string): string {
  const actual = fs.realpathSync(entry);
  if (!actual.startsWith(`${fs.realpathSync(root)}${path.sep}`))
    throw new AppError('INVALID_ARGS', message, { reason: PLUGIN_REASONS.invalidPlugin.reason });
  return actual;
}

class PluginSyncError extends Error {
  readonly failure: PluginSyncFailure;

  constructor(failure: PluginSyncFailure, cause?: unknown) {
    super(`Plugin synchronization failed: ${failure}`, { cause });
    this.failure = failure;
  }
}

export type PluginSyncHooks = {
  lockTimeoutMs: number;
  /** Rereads the caller's record under the lock. True means another writer already settled it. */
  isSettled: () => boolean;
  /** Runs once before npm starts. A throw defers the installation. */
  beforeStaging: () => void;
  /** Records the outcome under the lock, after the commit or after the stage was discarded. */
  settle: (outcome: { failure: PluginSyncOutcome } | undefined) => void;
};

/** Why a sync did not commit: a bounded failure, or a reason it stepped aside. */
export type PluginSyncOutcome = PluginSyncFailure | 'busy' | 'denied' | 'superseded';

const DENIED_CODES: ReadonlySet<unknown> = new Set(['EACCES', 'EPERM', 'EROFS']);

export function classifySyncError(error: unknown): PluginSyncOutcome {
  if (error instanceof PluginSyncError) return error.failure;
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  if (reason === PROCESS_LOCK_REASONS.timeout.reason) return 'busy';
  if (reason === PLUGIN_STORE_REASONS.configChanged.reason) return 'superseded';
  if (reason === PLUGIN_STORE_REASONS.homeNotPrivate.reason) return 'denied';
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (DENIED_CODES.has((cause as NodeJS.ErrnoException).code)) return 'denied';
  }
  return 'install failed';
}

/**
 * Moves each bare first-party registry selection to `version`, the release of the running core.
 * Pinned, ranged, tagged, artifact and third-party selections stay as they are, and a missing
 * selection is never added. All mismatches stage in one installation and publish in one config
 * write; a failure keeps every previous pointer.
 */
export async function syncFirstPartyPlugins(
  env: NodeJS.ProcessEnv,
  version: string,
  hooks: PluginSyncHooks,
): Promise<void> {
  const { firstPartyPluginPackages } = await import('@agent-device/contracts/plugin-installation');
  const firstParty = new Set(firstPartyPluginPackages());
  let settledElsewhere = false;
  await transactSelection(
    env,
    {
      kind: 'install',
      apply: async (selections, stage) => {
        if (hooks.isSettled()) {
          settledElsewhere = true;
          return;
        }
        const stale: string[] = [];
        for (const [name, selection] of Object.entries(selections)) {
          if (!firstParty.has(name) || !isBareRegistrySelection(name, selection)) continue;
          if (readInstalledVersion(stage.home, name, selection) !== version) stale.push(name);
        }
        if (stale.length === 0) return;
        hooks.beforeStaging();
        await stageCoreRelease(stage, stale, version, env);
        for (const name of stale) {
          const { options } = selections[name]!;
          selections[name] = { installation: stage.installation, ...(options ? { options } : {}) };
        }
      },
    },
    {
      lockTimeoutMs: hooks.lockTimeoutMs,
      settle: (failure) => {
        if (!settledElsewhere)
          hooks.settle(failure && { failure: classifySyncError(failure.error) });
      },
    },
  );
}

function isBareRegistrySelection(name: string, selection: PluginSelection): boolean {
  try {
    validatePluginSelection(name, selection);
  } catch {
    return false;
  }
  return selection.version === undefined && selection.artifact === undefined;
}

/**
 * The version an installation records. A missing or damaged manifest reads as no version, so the
 * sync replaces it; any other failure, such as a denied read, stops the sync.
 */
function readInstalledVersion(
  home: string,
  name: string,
  selection: PluginSelection,
): string | undefined {
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(
        path.join(installationDirectory(home, name, selection.installation), 'package.json'),
        'utf8',
      ),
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

async function stageCoreRelease(
  stage: PluginStage,
  names: readonly string[],
  version: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  createStageProject(stage.project);
  fs.writeFileSync(
    path.join(stage.project, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: Object.fromEntries(names.map((name) => [name, version])),
    }),
  );
  try {
    await installInProject(stage.project, env, { reportJson: true });
  } catch (error) {
    throw new PluginSyncError(npmSyncFailure(error), error);
  }
  try {
    for (const name of names) {
      const directory = installationDirectory(stage.home, name, stage.installation);
      assertInside(stage.project, directory, `Plugin package escaped its installation: ${name}`);
      const installed = await describeInstallation(name, directory, {
        installation: stage.installation,
      });
      if (installed.version !== version)
        throw new AppError('INVALID_ARGS', `Expected ${name}@${version}`);
      installed.assertCompatibleHost();
    }
  } catch (error) {
    throw new PluginSyncError('validation failed', error);
  }
}

const OFFLINE_NPM_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'ERR_SOCKET_TIMEOUT',
  'ETIMEDOUT',
]);

const POLICY_REFUSALS: ReadonlySet<unknown> = new Set([
  PLUGIN_STORE_REASONS.insecureRegistry.reason,
  PLUGIN_STORE_REASONS.sourceUnverified.reason,
]);

function npmSyncFailure(error: unknown): PluginSyncFailure {
  const details = normalizeError(error).details;
  if (POLICY_REFUSALS.has(details?.reason)) return 'validation failed';
  const code = (readNpmError(details?.stdout) ?? readNpmError(details?.stderr))?.code;
  if (code === 'ETARGET' || code === 'E404') return 'release unavailable';
  return code !== undefined && OFFLINE_NPM_CODES.has(code) ? 'offline' : 'install failed';
}
