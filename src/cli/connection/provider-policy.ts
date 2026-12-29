import { canonicalLeaseProvider } from '@agent-device/kernel/contracts';
import type { ConnectionProviderCapabilities } from '@agent-device/contracts/remote';
import {
  pluginConnectionInventory,
  primedPluginBuilder,
  pluginConnectionCapabilities,
  pluginLoadFailures,
  pluginConnectionNames,
  primePluginConnections,
} from '@agent-device/plugins/connection';
import { offersBuildsOnly } from '@agent-device/contracts/plugin-inventory';
import {
  buildsOnlyProviderError,
  vettedPluginVersion,
  pluginInstallCommand,
  pluginInstallationHint,
  type PluginReleaseDeclaration,
} from '@agent-device/contracts/plugin-installation';
import { readRegistryPluginSelection } from '@agent-device/plugins/store';
import { readVersion } from '@agent-device/host-kit/version';
import { AppError, PLUGIN_INSTALLATION_REASONS } from '@agent-device/kernel/errors';
import {
  getProviderPluginDeclaration,
  providerPluginAdmission,
  providerPluginConnectionCapabilities,
} from '@agent-device/contracts/provider-plugin-catalog';
import { ROUTING_PROVIDER_IDENTITIES } from '@agent-device/plugins/contract';

export type ConnectProvider = string;

/**
 * What a route on a remote connection needs from the provider's plugin.
 *
 * `drives-connection`: this process drives the connection, so only a working local plugin can serve
 * it. `dispatches-to-remote-daemon`: the command sends its request to a configured remote daemon,
 * whose own provider registration answers for the provider here. `reads-connection-record`: the
 * route reads stored connection state and does neither.
 */
export type ProviderRoute =
  | 'drives-connection'
  | 'dispatches-to-remote-daemon'
  | 'reads-connection-record';

function remoteDaemonConnection(
  leaseKind: 'proxy' | 'remote-provider',
): ConnectionProviderCapabilities {
  return {
    leaseKind,
    forgetsEndedConnectionLease: leaseKind === 'proxy',
    requiresAppAttachment: false,
    requiresRemoteDaemon: true,
    supportsArtifacts: false,
    supportsDeferredAppSelection: false,
    supportsDirectPortReverse: false,
    usesCloudWebDriverLease: false,
  };
}

/**
 * The provider a command on a remote connection uses: the stored connection's, then the remote
 * config profile's.
 */
export function connectionLeaseProvider(
  stored: { leaseProvider?: string } | null | undefined,
  profileLeaseProvider: string | undefined,
): string | undefined {
  return stored?.leaseProvider ?? profileLeaseProvider;
}

/**
 * Prepares installed plugins before a named or profile plugin provider is primed and admitted, so
 * its admission reads the release that matches this core. Routing providers and names the plugin
 * catalog lacks prepare nothing; catalog probes and teardown never call it.
 */
export async function preparePluginProvider(
  provider: string | undefined,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<void> {
  // The sync moves only first-party plugins, so an unknown name fails as unknown before any install.
  if (provider === undefined || !getProviderPluginDeclaration(provider)) return;
  const { prepareInstalledPlugins } = await import('@agent-device/plugins/plugin-sync');
  await prepareInstalledPlugins({ env }, { signal });
}

/**
 * Loads the plugin store before the first synchronous capability lookup for a provider, because a
 * plugin declares its capabilities in code, not in its manifest. A provider this host has no working
 * plugin for refuses here: only the loaded plugin can drive a connection, and the catalog's copy of
 * its declaration is not a runtime.
 */
export async function primeProviderConnection(
  provider: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (provider === undefined || ROUTING_PROVIDER_IDENTITIES.includes(provider)) return;
  await primePluginConnections(env);
  if (pluginConnectionCapabilities(provider, env) !== undefined) return;
  if (offersBuildsOnly(pluginConnectionInventory(env), provider))
    throw buildsOnlyProviderError(provider);
  const unavailable = providerPlugin(provider, env).catalogError();
  if (unavailable) throw unavailable;
}

export function isConnectProviderName(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): value is ConnectProvider {
  return (
    value !== undefined &&
    (ROUTING_PROVIDER_IDENTITIES.includes(value) ||
      pluginConnectionCapabilities(value, env) !== undefined)
  );
}

export async function readConnectProvider(
  positionals: string[],
  env: NodeJS.ProcessEnv,
): Promise<ConnectProvider | undefined> {
  const provider = canonicalLeaseProvider(positionals[0]);
  if (provider === undefined) return undefined;
  if (positionals.length > 1) {
    throw new AppError('INVALID_ARGS', 'connect accepts at most one provider positional.');
  }
  await primeProviderConnection(provider, env);
  if (isConnectProviderName(provider, env)) {
    return provider;
  }
  throw new AppError(
    'INVALID_ARGS',
    `Unknown connect provider: ${provider}. Supported providers: ${connectProviderNamesForError(env)}.`,
  );
}

export function connectProviderNamesForError(env: NodeJS.ProcessEnv = process.env): string {
  const names = [...ROUTING_PROVIDER_IDENTITIES, ...pluginConnectionNames(env)].join(', ');
  const failures = pluginLoadFailures(env).map(
    ({ package: name, provider, error }) =>
      `${name ?? provider ?? 'plugin store'}: ${error.message}`,
  );
  return failures.length === 0
    ? names
    : `${names}. Plugins that failed to load: ${failures.join('; ')}`;
}

/**
 * Whether a route admits `provider` itself before it authenticates or writes anything. The catalog
 * declares this per provider: `'provider'` means the core ships no runtime for it, so only its plugin
 * can supply it and a route that needs it here refuses it early. `'route'`, the default, keeps this
 * release's starting behavior: the connect handler admits a named provider, and the adapter that reads
 * a profile verifies the provider it names.
 */
export function requiresOwnProviderAdmission(provider: string | undefined): boolean {
  return providerPluginAdmission(provider) === 'provider';
}

/**
 * Loads the plugin store for a route on a remote connection, and refuses only where this host has to
 * supply the provider and cannot. A command that dispatches to a configured remote daemon is answered
 * by the daemon's own provider registration, so a plugin this host lacks is not that command's answer.
 * `connection status` reads a stored record and dispatches nothing: it needs no runtime here, only the
 * provider's declared capabilities, which its loaded plugin answers, or the plugin catalog's copy of
 * that declaration when the plugin is absent. Every other route is driven by this host, where only a
 * working plugin can serve it. All routes load the store when they can, so a connection keeps the
 * capabilities its provider declares.
 */
export async function admitProviderForRoute(
  provider: string | undefined,
  route: ProviderRoute,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (route === 'drives-connection') return primeProviderConnection(provider, env);
  if (provider !== undefined && !ROUTING_PROVIDER_IDENTITIES.includes(provider))
    await primePluginConnections(env);
}

/**
 * The route a command on a remote connection takes: a configured daemon base URL answers there, and no
 * base URL means this process drives the connection. The daemon client reads the same two settings and
 * treats an empty base URL as none, so this does too, and the daemon URL of a stored record counts.
 */
export function providerRouteForConnection(options: {
  daemonBaseUrl: string | undefined;
  env: NodeJS.ProcessEnv;
}): ProviderRoute {
  return (options.daemonBaseUrl ?? options.env.AGENT_DEVICE_DAEMON_BASE_URL)
    ? 'dispatches-to-remote-daemon'
    : 'drives-connection';
}

export function loadProviderPlugin(provider: string, env: NodeJS.ProcessEnv) {
  return primePluginConnections(env).then(
    () => providerPlugin(provider, env),
    (error: unknown) => ({ kind: 'load-failed', error, catalogError: () => undefined }) as const,
  );
}

function providerPlugin(provider: string, env: NodeJS.ProcessEnv) {
  const declaration = getProviderPluginDeclaration(provider);
  const inventory = pluginConnectionInventory(env);
  const claimed = inventory.find((entry) => entry.provider === provider);
  const selected = inventory.find(
    (entry) =>
      entry.provider === provider || (declaration && entry.package === declaration.package),
  );
  const failures = pluginLoadFailures(env).filter(
    (entry) => entry === selected || entry.package === undefined,
  );
  const installed = selected !== undefined || failures.length > 0;
  const catalogError = () => {
    if (!declaration) return;
    if (!installed)
      return new AppError(
        'UNSUPPORTED_OPERATION',
        `${declaration.label} requires the ${declaration.package} plugin.`,
        {
          reason: PLUGIN_INSTALLATION_REASONS.notInstalled.reason,
          provider,
          package: declaration.package,
          ...pluginInstallationHint(declaration, readVersion()),
        },
      );
    const registrySelection =
      selected?.source === 'store' && selected.package === declaration.package
        ? readRegistryPluginSelection(env, declaration.package)
        : undefined;
    const repair = registrySelection
      ? registryPluginRecoveryHint(declaration, registrySelection.version, readVersion())
      : '';
    return new AppError('UNSUPPORTED_OPERATION', `${declaration.label} plugin is unavailable.`, {
      reason: PLUGIN_INSTALLATION_REASONS.unavailable.reason,
      provider,
      package: declaration.package,
      ...(failures.length > 0 ? { failedPlugins: failures } : {}),
      hint: `Run agent-device plugins list --json to inspect the plugin and fix its configuration.${repair} Then retry your original command.`,
    });
  };
  const build = primedPluginBuilder(provider, env);
  if (build) return { kind: 'ready', build, catalogError } as const;
  if (claimed?.state === 'active') return { kind: 'no-builder', catalogError } as const;
  const error = (
    claimed ?? failures.find((f) => f.package === undefined && f.provider === undefined)
  )?.error;
  if (error)
    return {
      kind: 'load-failed',
      error: new AppError('COMMAND_FAILED', error.message, { reason: error.reason }, error),
      catalogError,
    } as const;
  if (declaration && installed) return { kind: 'unavailable', catalogError } as const;
  return { kind: 'absent', catalogError } as const;
}

function registryPluginRecoveryHint(
  declaration: PluginReleaseDeclaration,
  selector: string | undefined,
  coreVersion: string,
): string {
  const matchedVersion = vettedPluginVersion(declaration.package, coreVersion);
  const update = ` Reinstall it with agent-device plugins update ${declaration.package}`;
  if (selector === undefined) {
    if (matchedVersion) return `${update}.`;
    const install = pluginInstallCommand(declaration, coreVersion);
    return install.endsWith(` ${declaration.package}`)
      ? ' Use an explicit package version or tag to reinstall it.'
      : ` To choose a release, run ${install}.`;
  }

  const preserve = `${update} to keep its version selector.`;
  if (!matchedVersion || selector === matchedVersion) return preserve;
  return `${preserve} To replace its selector with the CLI-matched release (${matchedVersion}), run ${pluginInstallCommand(declaration, coreVersion)}.`;
}

/**
 * Reads routing capabilities, a loaded plugin's declaration, or the provider catalog without
 * loading a plugin. Returns undefined for providers with no available declaration.
 */
export function declaredConnectionCapabilities(
  provider: string | undefined,
  env: NodeJS.ProcessEnv,
): ConnectionProviderCapabilities | undefined {
  if (provider === 'proxy') return remoteDaemonConnection('proxy');
  if (provider === undefined || provider === 'cloud')
    return remoteDaemonConnection('remote-provider');
  return (
    pluginConnectionCapabilities(provider, env) ?? providerPluginConnectionCapabilities(provider)
  );
}

/** Installed providers declare their capabilities; the rest is the daemon's own routing. */
export function connectionProviderCapabilities(
  provider: string | undefined,
  env: NodeJS.ProcessEnv,
): ConnectionProviderCapabilities {
  return declaredConnectionCapabilities(provider, env) ?? remoteDaemonConnection('remote-provider');
}
