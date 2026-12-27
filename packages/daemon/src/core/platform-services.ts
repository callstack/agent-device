import type { AppleSessionObservation } from '@agent-device/contracts/apple-session-observation';
import type { PrepareAppleRunnerCacheWithoutDevice } from '@agent-device/contracts/command';
import type {
  DeviceBootObservationService,
  LaunchedDeviceProcessService,
} from '@agent-device/contracts/device-boot';
import type { SessionSurface } from '@agent-device/contracts/session';
import type { DeviceInfo } from '@agent-device/kernel/device';

/**
 * Concrete local readiness for one device, answering "does this local leaf have a readiness step,
 * and did it settle?" — the boolean keeps the daemon's TTL cache honest without a platform branch.
 */
export type EnsureLocalDeviceReady = (device: DeviceInfo, signal: AbortSignal) => Promise<boolean>;

/**
 * Root-composed platform services the daemon asks of the host machine for work that binds no
 * device runtime, over mechanics the daemon must never name or load itself. The observation and
 * launched-process members are published contracts types; readiness and open-target classification
 * are signatures declared here over neutral types. Device execution is NOT in this port and never
 * enters it (ADR 0019): it goes through the request-bound runtime binding
 * (`RequestExecutionScope.bindDevice`), whose owner facts stay the only admission authority.
 */
export type DaemonPlatformServices = Readonly<{
  appleSessionObservation: AppleSessionObservation;
  deviceBootObservation: DeviceBootObservationService;
  observeLocalAndroidAdbSerials(signal?: AbortSignal): Promise<readonly string[] | undefined>;
  launchedDeviceProcess: LaunchedDeviceProcessService;
  ensureLocalDeviceReady: EnsureLocalDeviceReady;
  resolveRequestedOpenSurface(params: {
    device: DeviceInfo;
    surfaceFlag: string | undefined;
    openTarget: string | undefined;
    existingSurface?: SessionSurface;
  }): SessionSurface;
  requireLocalMetro(port: number, projectRoot: string): Promise<void>;
  validateOpenRelaunchTarget(params: {
    target: string | undefined;
    platform: string | undefined;
    surface?: SessionSurface;
  }): Promise<string | undefined>;
  readIosInstallBundleId(
    appPath: string,
    appIdentifierHint?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  resolveSessionAppBundleIdForTarget(
    device: DeviceInfo,
    openTarget: string | undefined,
    currentAppBundleId: string | undefined,
  ): Promise<string | undefined>;
  /**
   * Builds or reuses the generic iOS simulator runner cache on this host, awaiting the build.
   * `prepare ios-runner --build-only` with no session and no device selector asks for it, and it
   * names no device runtime operation because it binds none: the cache identity is a host fact,
   * so no owner's facts can admit or refuse it and no device is claimed for it (#5510).
   */
  prepareAppleRunnerCacheWithoutDevice: PrepareAppleRunnerCacheWithoutDevice;
}>;
