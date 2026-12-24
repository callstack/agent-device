import { AppError } from '@agent-device/kernel/errors';
import type { ConnectionProviderCapabilities } from '@agent-device/contracts/remote';
import { resolveUserConfigPath } from '@agent-device/host-kit/path-resolution';
import type { PluginInventoryEntry } from '@agent-device/contracts/plugin-inventory';
import type { PluginConnection, PluginConnectionContext } from './contract.ts';
import { storePluginCandidates } from './store.ts';
import type { HostedAttachmentClaim, ResolvedProviderPlugins } from './registry.ts';

/** A plugin's connection as the client calls it: the registry adds the `host` to each context. */
export type PluginConnectionCallbacks = Readonly<{
  resolve(context: Omit<PluginConnectionContext, 'host'>): ReturnType<PluginConnection['resolve']>;
  verify(
    context: Omit<Pick<PluginConnectionContext, 'flags' | 'env' | 'cwd' | 'host'>, 'host'>,
  ): ReturnType<PluginConnection['verify']>;
}>;

export type RegisteredConnection = PluginConnectionCallbacks &
  Pick<PluginConnection, 'capabilities' | 'profileFacts'>;

// A plugin declares its connection capabilities in code, so a store plugin answers only once its
// package has loaded. A client loads the store once per process through primePluginConnections;
// every synchronous reader below then answers from that registry alone.
export type FailedPlugin = Extract<PluginInventoryEntry, { state: 'failed' }>;

type PrimedStore = Readonly<{
  connections: ReadonlyMap<string, RegisteredConnection>;
  inventory: readonly PluginInventoryEntry[];
  hostedAttachments: ResolvedProviderPlugins['hostedAttachments'];
  builders: ResolvedProviderPlugins['builders'];
}>;
const primed = new Map<string, PrimedStore>();

/** Loads the store's plugins into the connection registry this process reads capabilities from. */
export async function primePluginConnections(
  env: NodeJS.ProcessEnv,
  builtinProviders: readonly string[] = [],
): Promise<void> {
  if (primed.has(resolveUserConfigPath(env))) return;
  const { claimProviderIds, resolveProviderPlugins, hostedAttachmentClaimOf } =
    await import('./registry.ts');
  const resolved = await resolveProviderPlugins([
    ...claimProviderIds(builtinProviders),
    ...(await storePluginCandidates(env)),
  ]);
  primed.set(resolveUserConfigPath(env), {
    connections: resolved.connections,
    builders: resolved.builders,
    inventory: resolved.inventory(),
    hostedAttachments: new Map(
      [...resolved.hostedAttachments.keys()].flatMap((name) => {
        const claim = hostedAttachmentClaimOf(resolved.hostedAttachments, name);
        return claim ? [[name, [claim]] as const] : [];
      }),
    ),
  });
}

export async function pluginBuilder(provider: string, env: NodeJS.ProcessEnv) {
  try {
    await primePluginConnections(env);
  } catch (error) {
    return { kind: 'load-failed', error } as const;
  }
  const build = primed.get(resolveUserConfigPath(env))?.builders.get(provider);
  if (build) return { kind: 'ready', build } as const;
  const inventory = pluginConnectionInventory(env);
  const entry =
    inventory.find((item) => item.provider === provider) ??
    inventory.find(
      (item) =>
        item.state === 'failed' && item.package === undefined && item.provider === undefined,
    );
  if (entry?.state === 'active') return { kind: 'no-builder' } as const;
  if (entry?.state !== 'failed') return { kind: 'absent' } as const;
  const { error } = entry;
  return {
    kind: 'load-failed',
    error: new AppError('COMMAND_FAILED', error.message, { reason: error.reason }, error),
  } as const;
}

/** Drops the primed store, so the next prime reads a plugin set that this process changed. */
export function forgetPrimedPluginConnections(env: NodeJS.ProcessEnv): void {
  primed.delete(resolveUserConfigPath(env));
}

/**
 * The installed packages, sorted, that each declare exactly one provider able to drive a cloud-booked
 * session. Read after {@link primePluginConnections}.
 */
export function hostedAttachmentPackages(env: NodeJS.ProcessEnv): string[] {
  const store = primed.get(resolveUserConfigPath(env));
  return store ? [...store.hostedAttachments.keys()].sort() : [];
}

/** The hosted attachment claim of one installed package, or undefined when it is not eligible. */
export function hostedAttachmentClaim(
  packageName: string,
  env: NodeJS.ProcessEnv,
): HostedAttachmentClaim | undefined {
  return primed.get(resolveUserConfigPath(env))?.hostedAttachments.get(packageName)?.[0];
}

/** The primed connection of a store plugin, or undefined before priming or for an unknown provider. */
export function primedPluginConnection(
  provider: string,
  env: NodeJS.ProcessEnv,
): RegisteredConnection | undefined {
  return primed.get(resolveUserConfigPath(env))?.connections.get(provider);
}

/** The store plugins that failed to load, as the primed registry saw them. */
export function pluginLoadFailures(env: NodeJS.ProcessEnv): readonly FailedPlugin[] {
  return pluginConnectionInventory(env).filter(
    (entry): entry is FailedPlugin => entry.state === 'failed',
  );
}

/** The store inventory read when this process loaded its connection callbacks. */
export function pluginConnectionInventory(env: NodeJS.ProcessEnv): readonly PluginInventoryEntry[] {
  return primed.get(resolveUserConfigPath(env))?.inventory ?? [];
}

export function pluginConnectionCapabilities(
  provider: string | undefined,
  env: NodeJS.ProcessEnv,
): ConnectionProviderCapabilities | undefined {
  if (provider === undefined) return undefined;
  return primed.get(resolveUserConfigPath(env))?.connections.get(provider)?.capabilities;
}

export function pluginConnectionNames(env: NodeJS.ProcessEnv): string[] {
  const store = primed.get(resolveUserConfigPath(env));
  return store ? [...store.connections.keys()] : [];
}
