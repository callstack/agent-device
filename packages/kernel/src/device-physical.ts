import { isHandheldAppleDevice, type DeviceInfo } from './device.ts';

/**
 * A physical iPhone or iPad whose runner is reached through CoreDevice, the only physical Apple
 * leaf whose runner stays warm across `close`. Discovery records the backend, `coredevice` or the
 * usbmux-only `xctest`. A record without one, from an older source, counts as CoreDevice.
 */
export function isCoreDeviceHandheld(
  device: Pick<DeviceInfo, 'platform' | 'target' | 'appleOs' | 'kind' | 'iosPhysicalDeviceBackend'>,
): boolean {
  return (
    device.kind === 'device' &&
    isHandheldAppleDevice(device) &&
    device.iosPhysicalDeviceBackend !== 'xctest'
  );
}
