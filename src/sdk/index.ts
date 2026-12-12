import type { InProcessAgentDevice, StartAgentDeviceOptions } from './host-types.ts';

export { createAgentDeviceClient } from '@agent-device/client';
export { ensureDaemon } from './ensure-daemon.ts';
export {
  AppError,
  isAgentDeviceError,
  normalizeAgentDeviceError,
} from '@agent-device/kernel/errors';
export type { AgentDeviceClient } from '../client/client-types.ts';
export type {
  CaptureScreenshotResult,
  CaptureSnapshotResult,
  DeviceBootOptions,
  LeaseAllocateOptions,
  LeaseScopedOptions,
  PressOptions,
} from '@agent-device/contracts/client';
export { formatPinnedRef, type SnapshotNode } from '@agent-device/kernel/snapshot';

export type {
  InProcessAgentDevice,
  StartAgentDeviceOptions as StartInProcessAgentDeviceOptions,
} from './host-types.ts';

/** Start a local runtime without a daemon process or command server. Always await `close()` after use. */
export async function startInProcessAgentDevice(
  options: StartAgentDeviceOptions,
): Promise<InProcessAgentDevice> {
  const { startAgentDevice } = await import('../host.ts');
  return await startAgentDevice(options, 'in-process');
}
