import type { DeviceInfo } from '@agent-device/kernel/device';
import type { CloudArtifactProvider } from './cloud-artifacts.ts';
import type {
  DeviceInventoryProvider,
  DeviceLease,
  LeaseLifecycleProvider,
  ProviderAppCatalogHandler,
} from './device-provider.ts';
import type { Interactor, InteractorAppActions, RunnerContext } from './interactor-types.ts';

export type ProviderDeviceInstallResult = {
  bundleId?: string;
  packageName?: string;
  appName?: string;
  launchTarget?: string;
};

export type ProviderDeviceInstallOptions = {
  relaunch?: boolean;
  appIdentifierHint?: string;
  packageNameHint?: string;
};

export type ProviderPortReverseOptions = {
  leaseId: string;
  provider?: string;
  devicePort: number;
  hostPort: number;
  name: string;
};

export type ProviderExpiredLeaseRecovery = (lease: DeviceLease) => Promise<void>;

/** Required by plugin registration. Only the daemon needs the full interactor interface. */
export type ProviderRuntimeFacets<T extends InteractorAppActions = InteractorAppActions> = {
  provider: string;
  /** Non-secret identity of the effective account and API origin that can recover this runtime's rentals. */
  readonly rentalRecoveryPrincipal?: string;
  leaseLifecycle: LeaseLifecycleProvider;
  deviceInventoryProvider: DeviceInventoryProvider;
  ownsDevice(device: DeviceInfo): boolean;
  getInteractor(device: DeviceInfo, runnerContext?: RunnerContext): T | undefined;
  shutdown(): Promise<void>;
};

/** Provider adapter contract. Root owns active-runtime and request composition. */
export type ProviderDeviceRuntime = ProviderRuntimeFacets<Interactor> & {
  recoverExpiredLease?: ProviderExpiredLeaseRecovery;
  cloudArtifacts?: CloudArtifactProvider;
  appCatalog?: ProviderAppCatalogHandler;
  installApp?(
    device: DeviceInfo,
    app: string,
    appPath: string,
    options?: ProviderDeviceInstallOptions,
  ): Promise<ProviderDeviceInstallResult | undefined>;
  configurePortReverse?(
    options: ProviderPortReverseOptions,
  ): Promise<Record<string, unknown> | undefined>;
};
