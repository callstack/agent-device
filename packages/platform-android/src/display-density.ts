import type { DeviceInfo } from '@agent-device/kernel/device';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';

/**
 * The display density, in physical pixels per dp, that the daemon runtime last learned for each
 * Android device. It is the one record a dp request converts with, so every way the density can
 * change goes through the two transitions below:
 *
 * - {@link recordAndroidDisplayDensity}: every helper capture, whether or not the session keeps it,
 *   and a `wm density` read. A capture or read that reports no density clears the entry.
 * - {@link forgetAndroidDisplayDensity}: a fold, before and after its dispatch, since it can switch
 *   the display; a boot and a shutdown, since another emulator can come up on the same serial.
 *
 * Keyed by device id in a runtime slot, so two runtimes in one process never share an entry.
 */
const displayDensitySlot = Symbol('androidDisplayDensity');
const displayDensityByDevice = (): Map<string, number> =>
  runtimeSlot(displayDensitySlot, () => new Map<string, number>());

export function recordAndroidDisplayDensity(
  device: Pick<DeviceInfo, 'id'>,
  pixelDensity: number | undefined,
): void {
  if (isUsablePixelDensity(pixelDensity)) displayDensityByDevice().set(device.id, pixelDensity);
  else forgetAndroidDisplayDensity(device);
}

export function forgetAndroidDisplayDensity(device: Pick<DeviceInfo, 'id'>): void {
  displayDensityByDevice().delete(device.id);
}

export function knownAndroidDisplayDensity(device: Pick<DeviceInfo, 'id'>): number | undefined {
  return displayDensityByDevice().get(device.id);
}

/**
 * Reads `adb shell wm density`. With an override set it prints `Override density:` beside
 * `Physical density:`, and the override is what apps lay out with, so it wins. Android defines one
 * dp as one pixel at 160 dpi.
 */
export function parseAndroidWmDensity(stdout: string): number | undefined {
  const line = /Override density:\s*(\d+)/.exec(stdout) ?? /Physical density:\s*(\d+)/.exec(stdout);
  const dpi = Number(line?.[1]);
  return isUsablePixelDensity(dpi) ? dpi / 160 : undefined;
}

function isUsablePixelDensity(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
