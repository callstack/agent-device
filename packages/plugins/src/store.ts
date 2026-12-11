import { PLUGIN_REASONS } from './contract.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '@agent-device/kernel/record';
import { canonicalJson } from '@agent-device/kernel/collections';
import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import { runCmd } from '@agent-device/host-kit/command';
import { acquireProcessLock, publishFileSync, withProcessLock } from '@agent-device/host-kit/file';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import type { PluginCandidate } from './registry.ts';
import type { PluggedClaim } from './validate.ts';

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
} as const satisfies ReasonTable<'plugins'>;
export type PluginSelection = {
  installation: string;
  version?: string;
  options?: Record<string, unknown>;
  artifact?: { integrity: string; version: string };
  /** Present on a vendor row the DeviceRouter package staged; `version` is the router selector named. */
  router?: { version?: string };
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
        !isExactVersion(selection.artifact.version))) ||
    (selection.router !== undefined &&
      (!isRecord(selection.router) ||
        (selection.router.version !== undefined && !isVersionSelector(selection.router.version))))
  ) {
    throw new AppError('INVALID_ARGS', `Invalid plugin selection: ${name}`);
  }
}

/** Whether every DeviceRouter vendor plugin has a selection, read without the store lock. */
export async function deviceRouterVendorsSelected(env: NodeJS.ProcessEnv): Promise<boolean> {
  const { DEVICE_ROUTER_VENDOR_PACKAGES } =
    await import('@agent-device/contracts/plugin-installation');
  try {
    const plugins = readPluginConfig(env).plugins ?? {};
    return DEVICE_ROUTER_VENDOR_PACKAGES.every((name) => Object.hasOwn(plugins, name));
  } catch {
    return false;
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

async function installInProject(
  project: string,
  env: NodeJS.ProcessEnv,
  artifact?: string,
  reportJson = false,
) {
  await runCmd(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--global=false',
      '--prefix',
      project,
      '--workspaces=false',
      '--package-lock=true',
      // The store reads each plugin from the top-level node_modules, whatever the npm config says.
      '--install-strategy=hoisted',
      ...(reportJson ? ['--json'] : []),
      ...(artifact ? ['--', artifact] : []),
    ],
    { cwd: project, env, timeoutMs: 120_000 },
  );
}

type PluginStage = { home: string; installation: string; project: string };
type SelectionMutation<T> =
  | {
      kind: 'install';
      apply: (selections: Record<string, PluginSelection>, stage: PluginStage) => Promise<T>;
    }
  | { kind: 'remove'; apply: (selections: Record<string, PluginSelection>) => Promise<T> };

async function transactSelection<T>(
  env: NodeJS.ProcessEnv,
  mutation: SelectionMutation<T>,
): Promise<T> {
  const { home, configPath } = resolveStoreHome(env);
  return withProcessLock({
    acquire: () => acquireStoreLock(home),
    task: async () => {
      const config = readPluginConfig(env);
      const selections = { ...config.plugins };
      let stage: PluginStage | undefined;
      try {
        let result: T;
        if (mutation.kind === 'install') {
          stage = createStage(home);
          result = await mutation.apply(selections, stage);
        } else {
          result = await mutation.apply(selections);
        }
        publishSelections(configPath, config, selections);
        return result;
      } catch (error) {
        throw stage ? discardStage(stage, error) : error;
      }
    },
  });
}

/** The store's home, created on first use, and the config file that records its selections. */
function resolveStoreHome(env: NodeJS.ProcessEnv): { home: string; configPath: string } {
  const configPath = resolveUserConfigPath(env);
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  return { home: fs.realpathSync(path.dirname(configPath)), configPath };
}

/** Takes `plugins.lock`, waiting `timeoutMs` or the lock's default for another writer. */
function acquireStoreLock(home: string, timeoutMs?: number) {
  return acquireProcessLock({
    lockDirPath: path.join(home, 'plugins.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
    description: 'plugin installation',
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function createStage(home: string): PluginStage {
  const installation = crypto.randomUUID();
  return { home, installation, project: path.join(home, 'plugins', installation) };
}

/** Removes an unpublished stage. The error to report is `error`, or both errors when removal fails. */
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

function publishSelections(
  configPath: string,
  config: PluginConfig,
  selections: Record<string, PluginSelection>,
): void {
  publishFileSync({
    destination: configPath,
    contents: `${JSON.stringify({ ...config, plugins: selections }, null, 2)}\n`,
    mode: 0o600,
  });
}

/** Describes one staged package, naming the release npm resolved when it is not a usable plugin. */
async function describeStagedPlugin(stage: PluginStage, name: string): Promise<StoreInstallation> {
  const directory = installationDirectory(stage.home, name, stage.installation);
  return describeInstallation(name, directory, { installation: stage.installation }).catch(
    async (error: unknown) => {
      throw await nameResolvedRelease(error, name, directory);
    },
  );
}

async function stagePlugin(
  stage: PluginStage,
  name: string,
  requested: string | undefined,
  env: NodeJS.ProcessEnv,
  expectedVersion?: string,
  coreVersion = '0.0.0',
): Promise<void> {
  fs.mkdirSync(stage.project, { recursive: true, mode: 0o700 });
  const { DEVICE_ROUTER_PLUGIN_PACKAGE, deviceRouterVendorVersions } =
    await import('@agent-device/contracts/plugin-installation');
  const router = name === DEVICE_ROUTER_PLUGIN_PACKAGE;
  const selection = { requested, expectedVersion, coreVersion };
  fs.writeFileSync(
    path.join(stage.project, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { [name]: expectedVersion ?? requested ?? 'latest' },
    }),
  );
  try {
    await installInProject(stage.project, env, undefined, true);
  } catch (error) {
    throw await installFailure(error, name, selection);
  }
  const { readPackageJson } = await import('./discovery.ts');
  const manifest = readPackageJson(installationDirectory(stage.home, name, stage.installation));
  const vendors = router
    ? routerVendorVersions(manifest, name, deviceRouterVendorVersions)
    : undefined;
  const plugins = vendors ? Object.keys(vendors) : [name];
  const installations: StoreInstallation[] = [];
  for (const plugin of plugins) installations.push(await describeStagedPlugin(stage, plugin));
  if (vendors && installations.some(({ name: vendor, version }) => version !== vendors[vendor]))
    throw invalidRouterPackage(name);
  if (expectedVersion && manifest.version !== expectedVersion)
    throw new AppError(
      'INVALID_ARGS',
      `Expected ${name}@${expectedVersion}, installed ${String(manifest.version)}.`,
    );
  for (const installation of installations) installation.assertCompatibleHost();
}

type InstallSelection = {
  requested: string | undefined;
  /** The release the core chose for a bare install, when it chose one. */
  expectedVersion: string | undefined;
  coreVersion: string;
};

/**
 * The vendor versions of the DeviceRouter package, which must be exactly what this core expects
 * before any vendor is selected: its own name, and each expected vendor at the exact version this
 * core names for the router's release. The installed vendors are checked against the same versions
 * after npm resolves them.
 */
function routerVendorVersions(
  manifest: Record<string, unknown>,
  name: string,
  expected: (routerVersion: string) => Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (manifest.name !== name || typeof manifest.version !== 'string')
    throw invalidRouterPackage(name);
  const vendors = expected(manifest.version);
  const dependencies = isRecord(manifest.dependencies) ? manifest.dependencies : {};
  if (canonicalJson(dependencies) !== canonicalJson(vendors)) throw invalidRouterPackage(name);
  return vendors;
}

function invalidRouterPackage(name: string): AppError {
  return new AppError(
    'INVALID_ARGS',
    `${name} does not match the vendor plugins this agent-device expects.`,
    {
      reason: PLUGIN_REASONS.invalidPlugin.reason,
      package: name,
    },
  );
}

/**
 * A failed npm install as typed facts: the npm error code, never npm's output, which can carry
 * registry URLs and credentials. A missing release gets guidance.
 */
async function installFailure(
  error: unknown,
  name: string,
  { requested, expectedVersion, coreVersion }: InstallSelection,
): Promise<AppError> {
  const failure = error instanceof AppError ? error : undefined;
  const npmError = readNpmError(failure?.details?.stdout) ?? readNpmError(failure?.details?.stderr);
  const npmCode = npmError?.code;
  const unavailable = npmCode === 'ETARGET' || npmCode === 'E404';
  const version = expectedVersion ?? requested;
  const target = version === undefined ? name : `${name}@${version}`;
  // Only a release the core chose can be the one that matches this agent-device, and only a missing
  // target that npm names as that release is this plugin's own; any other is a dependency of it.
  const unpublished =
    expectedVersion !== undefined &&
    npmCode === 'ETARGET' &&
    npmError?.summary?.trim().replace(/\.$/, '').endsWith(` ${target}`) === true;
  return new AppError(
    failure?.code ?? 'COMMAND_FAILED',
    unpublished
      ? `${target}, the release that matches this agent-device, is not published.`
      : `Could not install ${target}.`,
    {
      ...(unavailable
        ? {
            reason: PLUGIN_STORE_REASONS.versionResolutionFailed.reason,
            hint: unpublished
              ? await unpublishedReleaseHint(name, coreVersion)
              : 'Check whether this release and its dependencies are available in your npm registry. Use an explicit selector to choose another release.',
          }
        : {}),
      ...(npmCode ? { npmCode } : {}),
      package: name,
      ...(version === undefined ? {} : { version }),
    },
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
  const { firstPartyPluginPackages, vettedPluginVersion, pluginInstallCommand } =
    await import('@agent-device/contracts/plugin-installation');
  const version = vettedPluginVersion(name, coreVersion);
  if (version) return version;
  if (!firstPartyPluginPackages().includes(name)) return undefined;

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
 * Installs, updates or removes one plugin selection. Adding the DeviceRouter package selects each
 * of its vendor plugins that has no selection yet, all from one installation. Install checks the staged
 * package's identity and version and resolves its entry to a readable file; the factory first runs
 * when the daemon next composes its plugins. A provider-id clash with another plugin or a built-in
 * is the registry's to settle then, by first claim.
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
      if (previous?.artifact) throw artifactUpdateRequiresRemove(name);
      const { DEVICE_ROUTER_PLUGIN_PACKAGE, DEVICE_ROUTER_VENDOR_PACKAGES } =
        await import('@agent-device/contracts/plugin-installation');
      const router = name === DEVICE_ROUTER_PLUGIN_PACKAGE;
      // The router adds only the vendors that have no selection. A selected vendor keeps its pin,
      // its installation and a local archive, so nothing is staged when every vendor is selected.
      const added = router
        ? DEVICE_ROUTER_VENDOR_PACKAGES.filter((vendor) => !Object.hasOwn(selections, vendor))
        : [name];
      if (added.length === 0) return;
      const requested =
        action === 'update' && isVersionSelector(previous?.version) ? previous.version : version;
      const defaultVersion =
        requested === undefined ? await managedPluginVersion(name, coreVersion) : undefined;
      await stagePlugin(stage, name, requested, env, defaultVersion, coreVersion);
      for (const plugin of added) {
        selections[plugin] = {
          installation: stage.installation,
          version: router ? undefined : requested,
          ...(isRecord(previous?.options) ? { options: previous.options } : {}),
          // The core-release sync moves a router-staged vendor only when the router was bare.
          ...(router ? { router: requested === undefined ? {} : { version: requested } } : {}),
        };
      }
    },
  });
}

function artifactUpdateRequiresRemove(name: string): AppError {
  return new AppError(
    'INVALID_ARGS',
    `Artifact plugin cannot be updated from the registry: ${name}`,
    {
      reason: PLUGIN_STORE_REASONS.artifactUpdateRequiresRemove.reason,
    },
  );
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
      fs.mkdirSync(project, { recursive: true, mode: 0o700 });
      const artifact = path.join(project, 'artifact.tgz');
      fs.writeFileSync(artifact, bytes, { mode: 0o600, flag: 'wx' });
      fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ private: true }));
      await installInProject(project, host.env, artifact);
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
      const root = fs.realpathSync(project);
      const actualDirectory = fs.realpathSync(directory);
      if (!actualDirectory.startsWith(`${root}${path.sep}`))
        throw new AppError('INVALID_ARGS', 'Artifact package escaped its installation', {
          reason: PLUGIN_REASONS.invalidPlugin.reason,
        });
      const manifestPath = fs.realpathSync(path.join(directory, 'package.json'));
      if (!manifestPath.startsWith(`${actualDirectory}${path.sep}`))
        throw new AppError('INVALID_ARGS', 'Artifact manifest escaped its package', {
          reason: PLUGIN_REASONS.invalidPlugin.reason,
        });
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

/** A bare first-party row the core-release sync moves to `version`. */
export type SyncTarget = { name: string; version: string };

/** The bounded cause of a failed core-release sync. It never carries npm output. */
export type SyncFailure =
  | 'offline'
  | 'release unavailable'
  | 'validation failed'
  | 'install failed';

/** The store under one held lock, as the core-release sync's effects use it. */
export type SyncSession = {
  /** The config identity read right after the lock was taken, before the config itself. */
  config: string | undefined;
  stale(core: string): Promise<SyncTarget[]>;
  stage(
    targets: readonly SyncTarget[],
  ): Promise<{ ok: true } | { ok: false; failure: SyncFailure }>;
  /** Publishes the staged rows once, or reports that the config changed since the lock was taken. */
  publish(current: () => string | undefined): 'published' | 'superseded';
  discard(): void;
  release(): Promise<void>;
};

/**
 * Opens the store for the core-release sync: \`plugins.lock\`, waited for at most \`timeoutMs\`, and
 * one config snapshot. Explicit plugin commands use \`transactSelection\` instead.
 */
export async function openSyncSession(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  identity: () => string | undefined,
): Promise<SyncSession> {
  const { home, configPath } = resolveStoreHome(env);
  const release = await acquireStoreLock(home, timeoutMs);
  let config: PluginConfig;
  const snapshot = identity();
  try {
    config = readPluginConfig(env);
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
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
    publish(current) {
      if (!stage || current() !== snapshot) {
        session.discard();
        return 'superseded';
      }
      const selections = { ...config.plugins };
      for (const { name } of staged)
        selections[name] = { ...selections[name]!, installation: stage.installation };
      publishSelections(configPath, config, selections);
      // The published installation is no longer this session's to discard.
      stage = undefined;
      return 'published';
    },
    discard() {
      if (stage) discardStage(stage, undefined);
      stage = undefined;
    },
    release,
  };
  return session;
}

async function staleCoreTargets(
  home: string,
  selections: Record<string, PluginSelection>,
  core: string,
): Promise<SyncTarget[]> {
  const { DEVICE_ROUTER_VENDOR_PACKAGES, firstPartyPluginPackages, vettedPluginVersion } =
    await import('@agent-device/contracts/plugin-installation');
  // The router itself is never a selection: sync moves its vendors, never expands it.
  const managed = new Set([...firstPartyPluginPackages(), ...DEVICE_ROUTER_VENDOR_PACKAGES]);
  const targets: SyncTarget[] = [];
  for (const [name, selection] of Object.entries(selections)) {
    const version = managed.has(name) ? vettedPluginVersion(name, core) : undefined;
    if (version === undefined || !(await followsCore(home, name, selection))) continue;
    if (readInstalledVersion(home, name, selection) !== version) targets.push({ name, version });
  }
  return targets;
}

/** A valid registry row with no selector of its own, nor from the router that staged it. */
async function followsCore(home: string, name: string, selection: PluginSelection) {
  try {
    validatePluginSelection(name, selection);
  } catch {
    return false;
  }
  if (selection.version !== undefined || selection.artifact !== undefined) return false;
  if (selection.router) return selection.router.version === undefined;
  // A router stage from before provenance was recorded may hold a pinned router: keep it.
  const { DEVICE_ROUTER_PLUGIN_PACKAGE } =
    await import('@agent-device/contracts/plugin-installation');
  return !fs.existsSync(
    installationDirectory(home, DEVICE_ROUTER_PLUGIN_PACKAGE, selection.installation),
  );
}

/** A missing or damaged manifest reads as no version; a denied read stops the sync. */
function readInstalledVersion(home: string, name: string, selection: PluginSelection) {
  const manifest = path.join(
    installationDirectory(home, name, selection.installation),
    'package.json',
  );
  try {
    const version: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'))?.version;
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
    await installInProject(stage.project, env, undefined, true);
  } catch (error) {
    const details = error instanceof AppError ? error.details : undefined;
    const code = (readNpmError(details?.stdout) ?? readNpmError(details?.stderr))?.code;
    if (code === 'ETARGET' || code === 'E404') return { ok: false, failure: 'release unavailable' };
    return {
      ok: false,
      failure: code && OFFLINE_NPM_CODES.has(code) ? 'offline' : 'install failed',
    };
  }
  try {
    for (const { name, version } of targets) {
      const installed = await describeStagedPlugin(stage, name);
      if (installed.version !== version) return { ok: false, failure: 'validation failed' };
      installed.assertCompatibleHost();
    }
  } catch {
    return { ok: false, failure: 'validation failed' };
  }
  return { ok: true };
}
