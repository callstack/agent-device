import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidAdbExecutor, AndroidAdbProvider } from './adb-executor.ts';
import { resolveAndroidAdbRoute } from './adb-provider-scope.ts';
import type { AndroidAdbRoute } from './adb-transport.ts';

const routeIds = new WeakMap<AndroidAdbRoute, number>();
const routeKeys = new WeakMap<AndroidAdbRoute, Set<string>>();
const closedRoutes = new WeakSet<AndroidAdbRoute>();
/** Keys of closed routes: an operation that still holds one keeps its state to itself. */
const closedKeys = new Set<string>();
/** The grammar of a key minted for one operation; no other key matches it. */
const OPERATION_KEY = /^[a-z]+:operation-\d+:/;
let nextRouteId = 1;
let nextOperationId = 1;

/**
 * The key of a device's helper state on the route a command takes: the install memo, the session,
 * the backoff, the holds, the exit-status probe and the pending retirement. The transport resolves
 * with it, so an explicit provider wins over the request scope, and the request scope over the host
 * adb. Each route has keys of its own, so two routes that use the same serial never share them.
 * A provider without a route, a bare executor and a closed route get a key no other operation can
 * derive, and {@link isAndroidHelperStateShared} answers `false` for it.
 */
export function getAndroidSnapshotHelperSessionDeviceKey(
  device: Pick<DeviceInfo, 'platform' | 'id'>,
  provider?: AndroidAdbProvider | AndroidAdbExecutor,
): string {
  const route = resolveAndroidAdbRoute(device, provider);
  if (!route || closedRoutes.has(route)) {
    return `${device.platform}:operation-${nextOperationId++}:${device.id}`;
  }
  let routeId = routeIds.get(route);
  if (routeId === undefined) {
    routeId = nextRouteId++;
    routeIds.set(route, routeId);
  }
  const key = `${device.platform}:route-${routeId}:${device.id}`;
  let keys = routeKeys.get(route);
  if (!keys) {
    keys = new Set();
    routeKeys.set(route, keys);
  }
  keys.add(key);
  return key;
}

/**
 * Whether helper state under this key may outlive the operation that made it: only an open route's
 * may. Operation-local state is never published, so no later operation can borrow it.
 */
export function isAndroidHelperStateShared(deviceKey: string): boolean {
  return !OPERATION_KEY.test(deviceKey) && !closedKeys.has(deviceKey);
}

/**
 * Closes a route: no key of it is derived again, and an operation that still holds one keeps its
 * state to itself. The answer is the keys its shared state lives under, for the close to stop and
 * clear.
 */
export function closeAndroidHelperRouteKeys(route: AndroidAdbRoute): readonly string[] {
  closedRoutes.add(route);
  const keys = [...(routeKeys.get(route) ?? [])];
  routeKeys.delete(route);
  for (const key of keys) closedKeys.add(key);
  return keys;
}
