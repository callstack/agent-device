import type { DeviceKind, PublicPlatform } from '@agent-device/kernel/device';
import type { JsonObject } from './json.ts';

export type PrepareIosRunnerCacheKind = 'exact' | 'miss' | 'release' | 'external';
export type PrepareIosRunnerArtifactState = 'valid' | 'rebuilt';

/**
 * One awaited build or reuse of the device-less iOS simulator runner cache: the outcome
 * `prepare ios-runner --build-only` reports, and the only runner-cache work that binds no
 * device runtime (#5510).
 */
export type PrepareRunnerCacheWithoutDeviceInput = Readonly<{
  /** The build phase's wall-clock budget; a build already past it fails, never continues. */
  timeoutMs?: number;
  /** Cancels the build; the request's own cancellation signal. */
  signal?: AbortSignal;
  logPath?: string;
  verbose?: boolean;
}>;

/** The build identity a device-less cache build certifies its artifacts under. */
export type PrepareRunnerCacheBuildIdentity = Readonly<{
  platform: PublicPlatform;
  deviceId: string;
  deviceName: string;
  kind: DeviceKind;
}>;

export type PrepareRunnerCacheWithoutDeviceResult = Readonly<{
  /** The stand-in the cache identity was resolved from; no device was resolved. */
  buildIdentity: PrepareRunnerCacheBuildIdentity;
  cache: PrepareIosRunnerCacheKind;
  artifact: PrepareIosRunnerArtifactState;
  buildMs: number;
  cacheKey?: string;
  xctestrunPath: string;
  /** The `xcodebuild` destination family the certified cache was built for. */
  destinationFamily: string;
  /** The `ARCHS=` build settings the build pinned, as the cache identity records them. */
  runnerArchBuildSettings: readonly string[];
}>;

/**
 * The host-scoped runner-cache build the daemon asks of root composition (ADR 0019 section 11)
 * when `prepare ios-runner --build-only` names no session and no device: it builds or reuses the
 * generic iOS simulator runner cache on this host, binds no device runtime, and claims no device.
 */
export type PrepareAppleRunnerCacheWithoutDevice = (
  input: PrepareRunnerCacheWithoutDeviceInput,
) => Promise<PrepareRunnerCacheWithoutDeviceResult>;

export type PrepareIosRunnerTiming = {
  totalMs: number;
  additiveParts: {
    buildMs?: number;
    connectAfterBuildMs: number;
    healthCheckMs: number;
  };
  containment: { connectMs?: ['buildMs']; healthCheckMs: [] };
  note: string;
};

/**
 * Public daemon result for `prepare ios-runner`. The runner-local prepare result
 * is projected by `prepareIosRunnerResponseData` with device identity and timing
 * guidance before it reaches the client.
 *
 * `prepare ios-runner --build-only` answers with the same fields and `buildOnly: true`:
 * its `deviceId`/`deviceName`/`kind` are the build-identity stand-in's, because no device
 * was resolved, and `connectMs`/`healthCheckMs` are `0` because that leg starts no runner.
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
  buildMs?: number;
  connectMs: number;
  healthCheckMs: number;
  xctestrunPath?: string;
  recoveryReason?: string;
  failureReason?: string;
  /** Set when the request built or reused the runner cache instead of preparing a device's runner. */
  buildOnly?: true;
  /** The `xcodebuild` destination family the certified cache was built for. */
  destinationFamily?: string;
  /** The runner cache key the artifacts were certified under. */
  cacheKey?: string;
  /** The `ARCHS=` build settings the build pinned, as the cache identity records them. */
  runnerArchBuildSettings?: readonly string[];
  timing: PrepareIosRunnerTiming;
  message: string;
};
