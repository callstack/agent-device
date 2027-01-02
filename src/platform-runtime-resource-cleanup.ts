import type { WebPlatformSelection } from '@agent-device/contracts/platform-plugin';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { isCoreDeviceHandheld } from '@agent-device/kernel/device-physical';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { isIosFamily, webBackendKeyOf } from '@agent-device/kernel/device';
import type { PlatformResourceCleanup } from '@agent-device/daemon';
import { emitDiagnostic, type ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import { loadAndroidMechanics } from './platform-runtime-android-mechanics.ts';

/** Focused durable-resource cleanup composed above daemon policy and concrete platforms. */
export async function resetAndroidSnapshotHelperRuntime(): Promise<void> {
  const { resetAndroidSnapshotHelperSessions } = await loadAndroidMechanics();
  await resetAndroidSnapshotHelperSessions();
}

async function stopAndroidHostSnapshotHelper(device: DeviceInfo): Promise<void> {
  const { stopAndroidHostSnapshotHelperSession } = await loadAndroidMechanics();
  await stopAndroidHostSnapshotHelperSession(device);
}

/** Only a macOS host has an `XCTestDevices` an older agent-device could have redirected. */
export async function restoreLegacyXctestDeviceSetRedirectRuntime(
  onDiagnostic: (diagnostic: ResourceDiagnostic) => void,
): Promise<void> {
  if (process.platform !== 'darwin') return;
  const { restoreLegacyXctestDeviceSetRedirect } =
    await import('@agent-device/platform-apple/runner-owner');
  await restoreLegacyXctestDeviceSetRedirect(onDiagnostic);
}

export function createPlatformResourceCleanup(
  host: HostEnvironment,
  web?: WebPlatformSelection,
): PlatformResourceCleanup {
  return Object.freeze({
    async stopSnapshotHelper(device, owner) {
      // A lease, shared or not, owns its device's helper route and closes it before the lease ends.
      if (device.platform !== 'android' || owner === 'lease') return;
      await stopAndroidHostSnapshotHelper(device);
    },
    async closeManagedBrowser(params) {
      if (params.device.platform !== 'web') return;
      const backendKey = webBackendKeyOf(params.device.id);
      if (backendKey === undefined) return;
      const provider = await web?.active?.operations.createProvider(backendKey);
      await provider?.close();
    },
    async cleanupSessionlessExecutionHost(device) {
      if (!isIosFamily(device)) return;
      const { resolveRunnerAppBundleId, stopIosRunnerSession } =
        await import('@agent-device/platform-apple/runner/operations');
      await stopIosRunnerSession(device.id);
      const bundleId = await resolveRunnerAppBundleId();
      const { closeIosApp } = await import('@agent-device/platform-apple/app-lifecycle');
      await closeIosApp(device, bundleId, undefined, host.env).catch((error) => {
        emitDiagnostic({
          level: 'debug',
          phase: 'ios_sessionless_runner_host_close_failed',
          data: {
            deviceId: device.id,
            bundleId,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      });
    },
    async stopKeptExecutionHost(device) {
      // The open's launch observation may have left its helper for a snapshot that never ran.
      if (device.platform === 'android') return await stopAndroidHostSnapshotHelper(device);
      if (!isCoreDeviceHandheld(device)) return;
      const { stopIosRunnerSession } =
        await import('@agent-device/platform-apple/runner/operations');
      await stopIosRunnerSession(device.id);
    },
    retainExecutionHostAfterClose(params) {
      return (
        ((isIosFamily(params.device) && params.device.kind === 'simulator') ||
          isCoreDeviceHandheld(params.device)) &&
        !params.shutdownRequested &&
        !params.hasScreenRecording &&
        !params.leaseWillEnd
      );
    },
  });
}
