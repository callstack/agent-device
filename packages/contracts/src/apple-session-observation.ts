import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DeviceInventoryRequest } from './device-inventory.ts';

export type AppleSessionObservation = Readonly<{
  observeRunnerSession(
    deviceId: string,
  ): Promise<Readonly<{ alive: boolean; sessionId: string }> | undefined>;
  /**
   * The booted iOS simulator `deviceId` in its device set, when it runs exactly one app, or
   * undefined. Ambiguous or failed probes are inconclusive; cancellation and missing context
   * propagate.
   */
  resolveSoleForegroundApp(
    options: Readonly<{ deviceId: string; simulatorSetPath?: string }>,
  ): Promise<Readonly<{ device: DeviceInfo; app: Readonly<{ bundleId: string }> }> | undefined>;
}>;

export type AppleSessionObservationHost = Readonly<{
  listLocalDevices(request: DeviceInventoryRequest): Promise<DeviceInfo[]>;
  shouldPropagateProbeError(error: unknown): boolean;
}>;
