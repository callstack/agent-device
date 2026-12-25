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
  /** What the latest capture of the device inside `run` measured; `undefined` if none did. */
  measured(deviceId: string): number | undefined;
}>;

type DensitySource = 'tree' | 'screenshot';
const requestDensities = new AsyncLocalStorage<{
  source: DensitySource;
  measured: Map<string, number | undefined>;
}>();

export function openDisplayDensityScope(source: DensitySource = 'tree'): DisplayDensityScope {
  const measured = new Map<string, number | undefined>();
  return {
    run: async (task) => await requestDensities.run({ source, measured }, task),
    measured: (deviceId) => measured.get(deviceId),
  };
}

/** Only the capture that owns the response geometry may record its density. */
export function recordDisplayDensity(
  deviceId: string,
  pixelDensity: number | undefined,
  source: DensitySource = 'tree',
): void {
  const scope = requestDensities.getStore();
  if (scope?.source !== source) return;
  const usable =
    typeof pixelDensity === 'number' && Number.isFinite(pixelDensity) && pixelDensity > 0;
  scope.measured.set(deviceId, usable ? pixelDensity : undefined);
}
