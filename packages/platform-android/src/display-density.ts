import type { DeviceInfo } from '@agent-device/kernel/device';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';

/**
 * The display density, in physical pixels per dp, that each Android helper capture measured, with
 * the monotonic instant (`performance.now()`) it measured it. A request reads only what was
 * measured since it started, so a density never carries from one request to the next: a later
 * request reads it again, whatever happened to the display or the device in between.
 *
 * Keyed by device id in a runtime slot, so two runtimes in one process never share an entry.
 */
type DisplayDensityMeasurement = Readonly<{ pixelDensity: number | undefined; atMs: number }>;

const displayDensitySlot = Symbol('androidDisplayDensity');
const displayDensityByDevice = (): Map<string, DisplayDensityMeasurement> =>
  runtimeSlot(displayDensitySlot, () => new Map<string, DisplayDensityMeasurement>());

/** Every parsed helper reply, whether or not its tree is kept; `undefined` when it reported none. */
export function recordAndroidDisplayDensity(
  device: Pick<DeviceInfo, 'id'>,
  pixelDensity: number | undefined,
): void {
  displayDensityByDevice().set(device.id, {
    pixelDensity: isUsablePixelDensity(pixelDensity) ? pixelDensity : undefined,
    atMs: performance.now(),
  });
}

/** The density the latest helper capture measured, if it measured one at or after `sinceMs`. */
export function androidDisplayDensityMeasuredSince(
  device: Pick<DeviceInfo, 'id'>,
  sinceMs: number,
): number | undefined {
  const measurement = displayDensityByDevice().get(device.id);
  return measurement !== undefined && measurement.atMs >= sinceMs
    ? measurement.pixelDensity
    : undefined;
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
