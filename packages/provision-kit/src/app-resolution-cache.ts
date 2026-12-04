const APP_RESOLUTION_CACHE_TTL_MS = 30_000;

const MAX_CACHED_DEVICES = 128;

export type AppResolutionCacheScope = {
  platform: 'android' | 'ios' | 'macos';
  deviceId: string;
  variant?: string;
};

type AppResolutionCacheEntry<T> = {
  value: T;
  expiresAtMs: number;
};

type AppResolutionCache<T> = {
  lookup(
    scope: AppResolutionCacheScope,
    target: string,
  ): {
    get(): T | undefined;
    set(value: T): T;
  };
  clear(scope: AppResolutionCacheScope): void;
  invalidateWhile<Result>(
    scope: AppResolutionCacheScope,
    operation: () => Promise<Result>,
  ): Promise<Result>;
};

export function createAppResolutionCache<T>(
  options: { ttlMs?: number; nowMs?: () => number } = {},
): AppResolutionCache<T> {
  const ttlMs = options.ttlMs ?? APP_RESOLUTION_CACHE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now;
  const devices = new Map<string, Map<string, AppResolutionCacheEntry<T>>>();
  const clearScope = (scope: AppResolutionCacheScope): void => {
    devices.delete(buildDeviceKey(scope));
  };

  return {
    lookup(scope, target) {
      const deviceKey = buildDeviceKey(scope);
      const key = [scope.variant ?? '', target.trim().toLowerCase()].join('\0');
      const deviceEntries = devices.get(deviceKey) ?? new Map<string, AppResolutionCacheEntry<T>>();
      devices.delete(deviceKey);
      if (devices.size >= MAX_CACHED_DEVICES) {
        const oldest = devices.keys().next();
        if (!oldest.done) devices.delete(oldest.value);
      }
      devices.set(deviceKey, deviceEntries);
      return {
        get() {
          const entry = deviceEntries.get(key);
          if (!entry) return undefined;
          if (entry.expiresAtMs <= nowMs()) {
            deviceEntries.delete(key);
            return undefined;
          }
          return entry.value;
        },
        set(value) {
          deviceEntries.set(key, { value, expiresAtMs: nowMs() + ttlMs });
          return value;
        },
      };
    },
    clear(scope) {
      clearScope(scope);
    },
    async invalidateWhile(scope, operation) {
      clearScope(scope);
      try {
        return await operation();
      } finally {
        // A concurrent name lookup can finish after the initial clear and repopulate stale data.
        clearScope(scope);
      }
    },
  };
}

function buildDeviceKey(scope: AppResolutionCacheScope): string {
  return [scope.platform, scope.deviceId].join('\0');
}
