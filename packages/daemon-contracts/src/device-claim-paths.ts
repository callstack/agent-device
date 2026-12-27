import { resolveDeviceClaimRoot } from '@agent-device/host-kit/path-resolution';
import crypto from 'node:crypto';
import path from 'node:path';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  canonicalDeviceId,
  hostDeviceIdOf,
  matchesPlatformSelector,
  PLATFORMS,
  type AppleOS,
  type DeviceIdentity,
  type DeviceInfo,
  type Platform,
  type PlatformSelector,
} from '@agent-device/kernel/device';

const ALL_APPLE_OS: Readonly<Record<AppleOS, true>> = {
  ios: true,
  ipados: true,
  tvos: true,
  watchos: true,
  visionos: true,
  macos: true,
};

const LOCAL_CLAIM_PLATFORM_COMBINATIONS: readonly Readonly<{
  platform: Platform;
  appleOs?: AppleOS;
}>[] = [
  ...PLATFORMS.filter((platform) => platform !== 'apple').map((platform) => ({ platform })),
  { platform: 'apple' },
  ...(Object.keys(ALL_APPLE_OS) as AppleOS[]).map((appleOs) => ({
    platform: 'apple' as const,
    appleOs,
  })),
];

export function canonicalLocalDeviceKey(device: DeviceInfo | DeviceIdentity): string {
  return formatLocalDeviceKey(
    'family' in device ? device.family : device.platform,
    device.appleOs,
    device.id,
  );
}

function formatLocalDeviceKey(
  platform: Platform,
  appleOs: AppleOS | undefined,
  id: string,
): string {
  return `local:${platform}:${appleOs ?? 'none'}:${id}`;
}

export function deviceClaimFileName(deviceKey: string): string {
  const hash = crypto.createHash('sha256').update(deviceKey).digest('hex');
  return `${hash}.json`;
}

export function resolveDeviceClaimPath(deviceKey: string, env: EnvMap): string {
  return path.join(resolveDeviceClaimRoot(env), deviceClaimFileName(deviceKey));
}

/**
 * Whether `fileName` is the canonical SHA-256 claim filename of `deviceId` (or, for a host-scoped
 * app/web device, its host) under any platform matching `platformSelector`.
 */
export function claimFileNameMatchesDeviceSelector(
  fileName: string,
  deviceId: string,
  platformSelector: PlatformSelector | undefined,
): boolean {
  const canonicalId = canonicalDeviceId(deviceId);
  const hostId = hostDeviceIdOf(canonicalId);
  const candidateIds = hostId === canonicalId ? [canonicalId] : [canonicalId, hostId];
  return LOCAL_CLAIM_PLATFORM_COMBINATIONS.some(
    (entry) =>
      matchesPlatformSelector(entry, platformSelector) &&
      candidateIds.some(
        (candidateId) =>
          deviceClaimFileName(formatLocalDeviceKey(entry.platform, entry.appleOs, candidateId)) ===
          fileName,
      ),
  );
}
