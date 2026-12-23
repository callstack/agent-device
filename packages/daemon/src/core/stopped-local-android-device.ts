import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import type {
  AndroidEmulatorLaunchIdentity,
  EnsureReadyInput,
} from '@agent-device/contracts/device-readiness-runtime';
import { ensureReadyUse } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { DaemonRequest } from './daemon-request.ts';
import { resolveSortedAndroidSerialAllowlist } from './device-readiness-input.ts';
import type { BindDeviceRuntime } from './request-runtime-binding.ts';

type RequestFlags = NonNullable<DaemonRequest['flags']>;

/**
 * Boots a local Android device that is not booted, such as a stopped AVD that inventory lists by
 * its AVD name, and returns the booted device with its adb serial. A command that addresses such
 * a device continues with the returned identity, so every later binding, claim and lock keys on
 * the serial. Returns undefined when the device needs no boot here.
 *
 * The resolved device is the boot target, so the request's `--serial` does not reach readiness.
 * Only the Android serial allowlist does: it bounds which serial the boot may come up on.
 *
 * The composed launch stop is required: after serial discovery, a boot that fails stops the
 * emulator it launched only through the stop's proof that no other session or claim owns it
 * (#4993). Before discovery names a serial there is no ownership to ask about, and the readiness
 * runtime keeps the launch running instead of settling it without that proof (#5759). A caller
 * with no stop to compose has no boot path here to give one.
 */
export async function bootStoppedLocalAndroidDevice(params: {
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  bindDevice: BindDeviceRuntime;
  flags: Pick<RequestFlags, 'androidDeviceAllowlist'>;
  env: EnvMap;
  deadlineAtMs: number | undefined;
  onAndroidEmulatorLaunch?: (identity: AndroidEmulatorLaunchIdentity | undefined) => void;
  stopUnownedAndroidEmulatorLaunch: NonNullable<
    EnsureReadyInput['stopUnownedAndroidEmulatorLaunch']
  >;
}): Promise<DeviceInfo | undefined> {
  const { device, owner } = params;
  if (owner.kind !== 'local-family' || device.platform !== 'android' || device.booted === true) {
    return undefined;
  }
  const readiness = await params.bindDevice(device, ensureReadyUse);
  return await readiness.operations.ensureReady({
    androidSerialAllowlist: resolveSortedAndroidSerialAllowlist(params.flags, params.env),
    deadlineAtMs: params.deadlineAtMs,
    onAndroidEmulatorLaunch: params.onAndroidEmulatorLaunch,
    stopUnownedAndroidEmulatorLaunch: params.stopUnownedAndroidEmulatorLaunch,
  });
}
