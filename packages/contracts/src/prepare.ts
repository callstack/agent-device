import type { DeviceKind, PublicPlatform } from '@agent-device/kernel/device';
import type { JsonObject } from './json.ts';

export type PrepareIosRunnerCacheKind = 'exact' | 'miss' | 'external';
export type PrepareIosRunnerArtifactState = 'valid' | 'rebuilt';

export type PrepareIosRunnerTiming = {
  totalMs: number;
  additiveParts: {
    /** Wall-clock boot time when prepare booted the Simulator itself; its artifact build overlaps it. */
    bootMs?: number;
    buildMs?: number;
    connectAfterBuildMs: number;
    healthCheckMs: number;
  };
  /** `connectMs: ['buildMs']` is only stated when no phase overlapped the build. */
  containment: { connectMs?: ['buildMs']; healthCheckMs: [] };
  note: string;
};

/**
 * Public daemon result for `prepare ios-runner`. The runner-local prepare result
 * is projected by `prepareIosRunnerResponseData` with device identity and timing
 * guidance before it reaches the client.
 */
export type PrepareCommandResult = {
  action: 'ios-runner';
  platform: PublicPlatform;
  deviceId: string;
  deviceName: string;
  kind: DeviceKind;
  durationMs: number;
  runner: JsonObject;
  cache?: PrepareIosRunnerCacheKind;
  artifact?: PrepareIosRunnerArtifactState;
  /** Wall-clock boot time when prepare booted the target itself; absent when it was already booted. */
  bootMs?: number;
  buildMs?: number;
  connectMs: number;
  healthCheckMs: number;
  xctestrunPath?: string;
  recoveryReason?: string;
  failureReason?: string;
  timing: PrepareIosRunnerTiming;
  message: string;
};
