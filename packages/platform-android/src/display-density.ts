import { AsyncLocalStorage } from 'node:async_hooks';
import type { AndroidDensityScope } from '@agent-device/contracts/android-observation';
import type { DeviceInfo } from '@agent-device/kernel/device';

/**
 * The densities one request's own helper captures measured, by device id. A capture records into
 * the scope it runs in, and outside a scope it records nothing, so a density never reaches another
 * request: not an overlapping one, and not a later one, which measures again.
 */
const requestDensities = new AsyncLocalStorage<Map<string, number | undefined>>();

export function createAndroidDensityScope(): AndroidDensityScope {
  const measured = new Map<string, number | undefined>();
  return {
    run: async (task) => await requestDensities.run(measured, task),
    measured: (device) => measured.get(device.id),
  };
}

/** Every parsed helper reply, whether or not its tree is kept; `undefined` when it reported none. */
export function recordAndroidDisplayDensity(
  device: Pick<DeviceInfo, 'id'>,
  pixelDensity: number | undefined,
): void {
  requestDensities
    .getStore()
    ?.set(device.id, isUsablePixelDensity(pixelDensity) ? pixelDensity : undefined);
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
