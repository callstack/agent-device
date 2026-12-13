import { AsyncLocalStorage } from 'node:async_hooks';
import {
  isAndroidAppSimulator,
  isApksimSerial,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';
import type { DaemonRequest } from './daemon-request.ts';

const local = new AsyncLocalStorage<true>();
export function withLocalSocket<T>(task: () => Promise<T>) {
  return local.run(true, task);
}

const reasons = {
  // Only an unleased request from the local Unix socket can use a host process.
  denied: { reason: 'REMOTE_HOST_INPUT_DENIED' },
} as const satisfies ReasonTable<'host local device'>;

export function allowsHostDevice(req: DaemonRequest) {
  return (
    local.getStore() === true &&
    !req.internal?.publicNetworkOnly &&
    !req.internal?.admittedLease &&
    !req.command.startsWith('lease_') &&
    Object.keys(leaseScopeFromRequest(req)).length === 0
  );
}

function refuse(): never {
  throw new AppError(
    'INVALID_ARGS',
    'APKSim requires an unleased local daemon socket. APKs run on the daemon host.',
    { reason: reasons.denied.reason, field: 'serial', retriable: false },
  );
}

export function assertLeaseDeviceKey(key?: string) {
  if (key && isApksimSerial(key.trim().replace(/^android:[^:]+:/, ''))) refuse();
}

export function assertHostSelector(req: DaemonRequest, serial?: string) {
  if (isApksimSerial(serial) && !allowsHostDevice(req)) refuse();
}

export function assertHostDevice(req: DaemonRequest, device: DeviceInfo) {
  if (isAndroidAppSimulator(device) && !allowsHostDevice(req)) refuse();
}

export function assertHostRequest(req: DaemonRequest) {
  assertHostSelector(req, req.flags?.serial);
  assertHostSelector(req, req.meta?.devicePin?.selector.serial);
  assertLeaseDeviceKey(leaseScopeFromRequest(req).deviceKey);
}
