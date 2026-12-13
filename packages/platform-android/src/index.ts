import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { OwnerIdentity } from '@agent-device/host-kit/process';
import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import type {
  InventoryPlatformModule,
  PlatformModuleMetadata,
} from '@agent-device/contracts/platform-module';
import type { PlatformRuntimeModule } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceShutdownRuntimeDependencies } from '@agent-device/contracts/device-shutdown-runtime';
import type { AndroidInventoryConfig } from './inventory-config.ts';
import type {
  AndroidObservationAdapter,
  AndroidObservationHost,
} from '@agent-device/contracts/android-observation';

const metadata = Object.freeze({
  family: 'android',
} satisfies PlatformModuleMetadata);

export type { AndroidInventoryConfig } from './inventory-config.ts';

export async function cleanupApksimForOwner(
  host: HostEnvironment,
  owner: OwnerIdentity,
): Promise<void> {
  const { cleanupApksimForOwner: cleanup } = await import('./apksim/owner.ts');
  await cleanup(host, owner);
}

/** Package-owned Android observation policy, loaded only when a daemon request needs it. */
export function createAndroidObservationAdapter(
  host: AndroidObservationHost,
): AndroidObservationAdapter {
  let implementation: Promise<AndroidObservationAdapter> | undefined;
  const load = () => {
    implementation ??= import('./observation.ts').then(({ createAndroidObservationAdapter }) =>
      createAndroidObservationAdapter(host),
    );
    return implementation;
  };
  return Object.freeze({
    readAppState: async (...args) => await (await load()).readAppState(...args),
    readBlockingDialog: async (...args) => await (await load()).readBlockingDialog(...args),
    readAppFocus: async (...args) => await (await load()).readAppFocus(...args),
    readSnapshotNodes: async (...args) => await (await load()).readSnapshotNodes(...args),
    tap: async (...args) => await (await load()).tap(...args),
    openApp: async (...args) => await (await load()).openApp(...args),
    readScreenSize: async (...args) => await (await load()).readScreenSize(...args),
    isPermissionPackage: async (...args) => await (await load()).isPermissionPackage(...args),
  });
}

export async function readAndroidAppStateWithExecutor(
  run: import('./app-state.ts').AndroidCommandExecutor,
  signal?: AbortSignal,
): Promise<AppStateRuntimeResult> {
  const { readAndroidAppStateWithExecutor: read } = await import('./app-state.ts');
  return await read(run, signal);
}

/** What the composition root supplies before this package's runtime can reach a device. */
export type AndroidRuntimeModuleDependencies = Readonly<{
  /**
   * Binds the process-wide adb host port (`bindAndroidAdbHost`) the runtime's mechanics run
   * through. Awaited before the runtime loads, so no caller has to import anything first.
   */
  bindAdbHost(): Promise<void>;
}>;

export function createAndroidRuntimeModule(
  dependencies: AndroidRuntimeModuleDependencies,
): PlatformRuntimeModule {
  return Object.freeze({
    ...metadata,
    loadRuntime: async (host) => {
      await dependencies.bindAdbHost();
      const { createAndroidPlatformRuntime } = await import('./runtime.ts');
      return createAndroidPlatformRuntime(host);
    },
  } satisfies PlatformRuntimeModule);
}

export function createAndroidInventoryModule(
  config: AndroidInventoryConfig,
): InventoryPlatformModule<'android'> {
  const capturedConfig = Object.freeze({
    sdkRoots: Object.freeze([
      ...new Set(config.sdkRoots.map((root) => root.trim()).filter(Boolean)),
    ]),
  });
  return Object.freeze({
    ...metadata,
    loadInventory: async (host) => {
      const { createAndroidInventory } = await import('./inventory.ts');
      return createAndroidInventory(host, capturedConfig);
    },
  });
}

/** Loads Android shutdown mechanics only when the neutral shutdown capability is exercised. */
export async function loadShutdownRuntime(
  dependencies: Pick<DeviceShutdownRuntimeDependencies, 'commands' | 'stateDir'>,
) {
  const { createAndroidShutdownRuntime } = await import('./shutdown/runtime.ts');
  return createAndroidShutdownRuntime(dependencies);
}
