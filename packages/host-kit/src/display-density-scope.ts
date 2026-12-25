import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The display densities, in physical pixels per dp, that one request's own captures measured, by
 * device id. The daemon opens one scope for every routed request and dispatches inside it; a
 * capture records into the scope it runs in, and outside a scope it records nothing. So a density
 * never reaches another request: not an overlapping one, not a nested one, and not a later one,
 * which measures again.
 */
export type DisplayDensityScope = Readonly<{
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Tree geometry takes precedence over screenshot pixels, in either capture order. */
  measured(deviceId: string): number | undefined;
}>;

type DensitySource = 'tree' | 'screenshot';
const requestDensities = new AsyncLocalStorage<
  Record<DensitySource, Map<string, number | undefined>>
>();

export function openDisplayDensityScope(): DisplayDensityScope {
  const tree = new Map<string, number | undefined>();
  const screenshot = new Map<string, number | undefined>();
  return {
    run: async (task) => await requestDensities.run({ tree, screenshot }, task),
    measured: (deviceId) => tree.get(deviceId) ?? screenshot.get(deviceId),
  };
}

export function recordDisplayDensity(
  deviceId: string,
  pixelDensity: number | undefined,
  source: DensitySource = 'tree',
): void {
  const usable =
    typeof pixelDensity === 'number' && Number.isFinite(pixelDensity) && pixelDensity > 0;
  requestDensities.getStore()?.[source].set(deviceId, usable ? pixelDensity : undefined);
}
