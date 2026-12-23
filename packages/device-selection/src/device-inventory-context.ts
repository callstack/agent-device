import { AppError, isRequestCanceledError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import type {
  ComposedDeviceInventoryGateways,
  DeviceInventoryDiscovery,
} from '@agent-device/contracts/platform-module';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AsyncLocalStorage } from 'node:async_hooks';

/** Why the request-scoped inventory context rule refuses to answer at all. */
const INVENTORY_CONTEXT_REASONS = {
  // Inventory was reached outside a request, so no request scope carries its gateways.
  contextUnavailable: { reason: 'device_inventory_context_unavailable' },
} as const satisfies ReasonTable<'device selection'>;

type DeviceInventoryContext = ComposedDeviceInventoryGateways &
  Readonly<{
    requestScope: PlatformRequestScope;
    admitSerial?: (serial?: string) => void;
    visible?: (device: DeviceInfo) => boolean;
  }>;

const deviceInventoryContext = new AsyncLocalStorage<DeviceInventoryContext>();

export async function withDeviceInventoryContext<T>(
  context: DeviceInventoryContext,
  task: () => Promise<T>,
): Promise<T> {
  return await deviceInventoryContext.run(context, task);
}

/**
 * The composition root's installed-app probe, or undefined where no probe was installed:
 * device selection then falls back to the ordinary inventory rules instead of narrowing
 * by installed app.
 */
export function readInstalledAppProbe() {
  return deviceInventoryContext.getStore()?.findInstalledApp;
}

/** The composition root's app-device resolver, or undefined where none was installed. */
export function readAppDeviceResolver() {
  return deviceInventoryContext.getStore()?.resolveAppDevice;
}

export async function listDeviceInventory(request: DeviceInventoryRequest): Promise<DeviceInfo[]> {
  return await discoverFrom('providerFirst', request);
}

/**
 * Reads one inventory under the request scope. `signal` stops this read earlier than the request
 * does; the request's own cancellation still applies.
 */
export async function readDeviceInventory(
  request: DeviceInventoryRequest,
  signal?: AbortSignal,
): Promise<DeviceInventoryDiscovery> {
  const context = requiredContext();
  context.admitSerial?.(request.serial);
  const result = await context.providerFirst.discoverWithSource(
    request,
    narrowedScope(context, signal),
  );
  return {
    devices: result.devices
      .filter((device) => context.visible?.(device) ?? true)
      .map((device) => ({ ...device })),
    source: result.source,
  };
}

/** Lists local devices under the request scope; `signal` works as in {@link readDeviceInventory}. */
export async function listLocalDeviceInventory(
  request: DeviceInventoryRequest,
  signal?: AbortSignal,
): Promise<DeviceInfo[]> {
  return await discoverFrom('localOnly', request, signal);
}

async function discoverFrom(
  gateway: 'providerFirst' | 'localOnly',
  request: DeviceInventoryRequest,
  signal?: AbortSignal,
): Promise<DeviceInfo[]> {
  const context = requiredContext();
  context.admitSerial?.(request.serial);
  const devices = await context[gateway].discover(request, narrowedScope(context, signal));
  return devices
    .filter((device) => context.visible?.(device) ?? true)
    .map((device) => ({ ...device }));
}

function narrowedScope(
  context: DeviceInventoryContext,
  signal: AbortSignal | undefined,
): PlatformRequestScope {
  if (!signal) return context.requestScope;
  return {
    ...context.requestScope,
    signal: AbortSignal.any([context.requestScope.signal, signal]),
  };
}

function requiredContext(): DeviceInventoryContext {
  const context = deviceInventoryContext.getStore();
  if (!context) {
    throw new AppError(
      'COMMAND_FAILED',
      'Device inventory gateway is unavailable outside request execution',
      { reason: INVENTORY_CONTEXT_REASONS.contextUnavailable.reason },
    );
  }
  return context;
}

export function shouldPropagateDeviceInventoryProbeError(error: unknown): boolean {
  if (isRequestCanceledError(error)) return true;
  if (
    error instanceof AppError &&
    error.code === 'COMMAND_FAILED' &&
    error.details?.reason === INVENTORY_CONTEXT_REASONS.contextUnavailable.reason
  ) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}
