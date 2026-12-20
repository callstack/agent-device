import type { HostedPluginAttachment } from '@agent-device/contracts/hosted-attachment';
import { AppError, cloudPluginRequiredError } from '@agent-device/kernel/errors';
import { pluginInstallCommand } from '@agent-device/contracts/plugin-installation';
import { readVersion } from '@agent-device/host-kit/version';
import type { PlatformHost } from '@agent-device/plugins/contract';
import type {
  PluginCandidate,
  PluginRegistryPolicy,
  ProviderRegistry,
} from '@agent-device/plugins/registry';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { ProviderDeviceRuntime } from '@agent-device/contracts/device';
import type {
  PluginCleanupOutcome,
  PluginInventoryEntry,
} from '@agent-device/contracts/plugin-inventory';
import type { PlatformRuntimeProviderRegistration } from './platform-runtime-gateway.ts';

export type ProviderRuntimeComposition = Readonly<{
  platforms: ProviderRegistry['platforms'];
  platformLeaves: ProviderRegistry['platformLeaves'];
  assertSelectionCurrent?: PluginRegistryPolicy['assertSelectionCurrent'];
  resolveReplayBackend: import('@agent-device/plugins/replay-backend').ReplayBackendResolver;
  resolveReplayExecution: import('@agent-device/contracts/replay-execution').ReplayExecutionResolver;
  runtimes: readonly ProviderDeviceRuntime[];
  platformModules: readonly PlatformRuntimeProviderRegistration[];
  /** The registry's active, dormant, and failed plugin claims. */
  inventory: readonly PluginInventoryEntry[];
  /** Shuts down every registered runtime and runs its plugin's cleanup; the one cleanup owner. */
  shutdown(): Promise<readonly PluginCleanupOutcome[]>;
}>;

/**
 * The daemon's providers from one registry: the built-in platforms, then the plugin store. A plugin
 * that cannot register is listed in the inventory; the others still register.
 */
export async function createDaemonProviderRuntimeComposition(
  host: HostEnvironment,
  platformHost: PlatformHost,
  hostedAttachment?: HostedPluginAttachment,
): Promise<ProviderRuntimeComposition> {
  const { storePluginCandidates, createPluginSelectionGuard } =
    await import('@agent-device/plugins/store');
  // The daemon's own identity reads answer from the installed darwin-identity plugin, if one is
  // installed; a standalone daemon reaches this through its composition like a launched child does.
  const { prepareDarwinIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  await prepareDarwinIdentityReader(host.env);
  const stored = await storePluginCandidates(host.env);
  // An attachment daemon loads exactly the package the session names, and no other store plugin.
  const candidates = hostedAttachment
    ? stored.filter(({ package: name }) => name === hostedAttachment.plugin)
    : stored;
  return await composeProviderRuntime(host, candidates, {
    platformHost,
    // The guard stamps every installed package, so a package this daemon never loaded is not stale.
    assertSelectionCurrent: createPluginSelectionGuard(stored, host.env),
    hostedAttachment,
  });
}

/** Composes the built-in platforms followed by supplied candidates without reading the plugin store. */
export async function createEmbeddedProviderRuntimeComposition(
  host: HostEnvironment,
  candidates: readonly PluginCandidate[],
  platformHost: PlatformHost,
): Promise<ProviderRuntimeComposition> {
  return await composeProviderRuntime(host, candidates, {
    platformHost,
  });
}

async function composeProviderRuntime(
  host: HostEnvironment,
  candidates: readonly PluginCandidate[],
  policy: PluginRegistryPolicy & { platformHost: PlatformHost },
): Promise<ProviderRuntimeComposition> {
  const { hostedAttachmentClaimOf, resolveProviderPlugins, startProviderRegistry } =
    await import('@agent-device/plugins/registry');
  const { builtinPlatformCandidates } = await import('./platform-runtime/platform-plugins.ts');
  const resolved = await resolveProviderPlugins([...builtinPlatformCandidates(), ...candidates]);
  const hosted = policy.hostedAttachment;
  const hostedClaim = hosted && hostedAttachmentClaimOf(resolved.hostedAttachments, hosted.plugin);
  if (hosted && !hostedClaim)
    throw cloudPluginRequiredError(
      hosted.plugin,
      true,
      pluginInstallCommand({ package: hosted.plugin }, readVersion()),
    );
  const registry = await startProviderRegistry(resolved, host, {
    ...policy,
    hostCapabilities: async (environment) =>
      (await import('./provider-plugin-host-capabilities.ts')).createProviderHostCapabilities(
        environment,
      ),
  });
  if (
    hostedClaim &&
    !registry.registrations.some(({ provider }) => provider === hostedClaim.provider)
  ) {
    await registry.close();
    throw hostedBindFailure(registry.inventory, hostedClaim.provider);
  }
  return Object.freeze({
    platforms: registry.platforms,
    platformLeaves: registry.platformLeaves,
    assertSelectionCurrent: policy.assertSelectionCurrent,
    runtimes: Object.freeze(registry.registrations.map(({ runtime }) => runtime)),
    platformModules: Object.freeze(
      registry.registrations.map(({ runtime, platformModule }) => ({
        runtime,
        module: platformModule,
      })),
    ),
    inventory: registry.inventory,
    resolveReplayBackend: registry.resolveReplayBackend,
    resolveReplayExecution: registry.resolveReplayExecution,
    shutdown: registry.close,
  });
}

/**
 * The bind failure of the hosted provider, keeping only its typed reason: a plugin's own message
 * or details can describe its attachment input.
 */
function hostedBindFailure(inventory: readonly PluginInventoryEntry[], provider: string): AppError {
  const entry = inventory.find((item) => item.provider === provider);
  const error = entry?.state === 'failed' ? entry.error : undefined;
  return new AppError(
    error?.code ?? 'COMMAND_FAILED',
    'The installed plugin could not attach to the session.',
    error?.reason ? { reason: error.reason } : {},
  );
}
