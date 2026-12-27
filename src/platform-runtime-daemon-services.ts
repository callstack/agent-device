import { appleSessionObservation } from './platform-runtime-apple-resources.ts';
import { deviceBootObservation, launchedDeviceProcess } from './platform-runtime-device-boot.ts';
import { ensureLocalPlatformDeviceReady } from './platform-runtime-device-ready.ts';
import {
  resolveRequestedOpenSurface,
  resolveSessionAppBundleIdForTarget,
  validateOpenRelaunchTarget,
} from './platform-runtime-open-target.ts';
import { prepareAppleRunnerCacheWithoutDevice } from './platform-runtime-apple-runner-cache.ts';
import type { DaemonPlatformServices } from '@agent-device/daemon';
import { loadAndroidMechanics } from './platform-runtime-android-mechanics.ts';

/**
 * Root composition of the daemon's platform-services port (ADR 0019 section 11). Each member is
 * already the neutral contract the daemon consumes; this module is what names the concrete
 * adapters, so no daemon file has to. Device execution never enters here — it reaches the device
 * through the request-bound runtime binding, whose owner facts stay the only admission authority.
 */
export function createDaemonPlatformServices(): DaemonPlatformServices {
  return Object.freeze({
    appleSessionObservation,
    deviceBootObservation,
    observeLocalAndroidAdbSerials: async (signal) => {
      const { observeAndroidAdbDevices } = await loadAndroidMechanics();
      return (await observeAndroidAdbDevices(signal))?.map(({ serial }) => serial);
    },
    launchedDeviceProcess,
    ensureLocalDeviceReady: ensureLocalPlatformDeviceReady,
    resolveRequestedOpenSurface,
    requireLocalMetro: async (port: number, root: string) =>
      (await import('@agent-device/react-native')).requireLocalMetro(port, root),
    validateOpenRelaunchTarget,
    resolveSessionAppBundleIdForTarget,
    readIosInstallBundleId: async (appPath, hint, signal) =>
      (await import('@agent-device/platform-apple/install-artifact')).readIosInstallBundleId(
        appPath,
        hint,
        signal,
      ),
    prepareAppleRunnerCacheWithoutDevice,
  });
}
