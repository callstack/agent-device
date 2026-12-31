import { isHandheldAppleDevice, type DeviceInfo } from './device.ts';

/**
 * A physical iPhone or iPad whose runner is reached through CoreDevice, the only physical Apple
 * leaf whose runner stays warm across `close`. Discovery records a backend only for the usbmux-only
 * `xctest` one, so a record without a backend is CoreDevice.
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
