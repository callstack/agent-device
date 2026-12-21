import {
  isIosFamily,
  matchesDeviceNameSelector,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

export type PullIosAppGroupFileInput = Readonly<{
  host: HostEnvironment;
  appGroup: string;
  remotePath: string;
  outPath: string;
  appBundleId?: string;
  udid?: string;
  deviceName?: string;
  iosSimulatorDeviceSet?: string;
  signal?: AbortSignal;
}>;

export type PullIosAppGroupFileResult = Readonly<{
  platform: 'ios';
  deviceId: string;
  deviceName: string;
  kind: 'device' | 'simulator';
  appGroup: string;
  appBundleId?: string;
  remotePath: string;
  localPath: string;
}>;

export async function pullIosAppGroupFile(
  input: PullIosAppGroupFileInput,
): Promise<PullIosAppGroupFileResult> {
  const signal = input.signal ?? new AbortController().signal;
  const device = await selectIosTargetDevice(input, signal);
  const baseResult = {
    platform: 'ios' as const,
    deviceId: device.id,
    deviceName: device.name,
    appGroup: input.appGroup,
    remotePath: input.remotePath,
    localPath: input.outPath,
  };
  if (device.kind === 'simulator') {
    const appBundleId = input.appBundleId?.trim();
    if (!appBundleId) {
      throw new AppError(
        'INVALID_ARGS',
        'pull requires --app <bundle-id> when targeting an iOS simulator.',
        { deviceId: device.id, appGroup: input.appGroup },
      );
    }
    const { copySimulatorAppGroupFile } = await import('@agent-device/platform-apple/simctl');
    await copySimulatorAppGroupFile(device, {
      appBundleId,
      appGroup: input.appGroup,
      remotePath: input.remotePath,
      outPath: input.outPath,
      signal,
    });
    return { ...baseResult, kind: 'simulator', appBundleId };
  }
  const { resolveIosPhysicalDeviceControl } =
    await import('@agent-device/platform-apple/physical-device');
  await resolveIosPhysicalDeviceControl(device).copyAppGroupFile(device, {
    appGroup: input.appGroup,
    remotePath: input.remotePath,
    outPath: input.outPath,
    signal,
  });
  return { ...baseResult, kind: 'device' };
}

async function selectIosTargetDevice(
  input: PullIosAppGroupFileInput,
  signal: AbortSignal,
): Promise<DeviceInfo> {
  const [{ inventoryModule }, { createDeviceInventoryHost }] = await Promise.all([
    import('@agent-device/platform-apple'),
    import('../platform-runtime-host.ts'),
  ]);
  const inventory = await inventoryModule.loadInventory(createDeviceInventoryHost(input.host));
  const discovered = await inventory.discover(
    {
      platform: 'ios',
      ...(input.udid ? { udid: input.udid } : {}),
      ...(input.deviceName ? { deviceName: input.deviceName } : {}),
      ...(input.iosSimulatorDeviceSet ? { iosSimulatorSetPath: input.iosSimulatorDeviceSet } : {}),
    },
    {
      signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  );
  const candidates = discovered.filter((device) => isIosFamily(device));
  if (input.udid) {
    const exact = candidates.find((device) => device.id === input.udid);
    if (exact) return exact;
    throw new AppError('DEVICE_NOT_FOUND', `No iOS device found for UDID ${input.udid}.`, {
      udid: input.udid,
    });
  }
  if (input.deviceName) {
    const matched = candidates.filter((device) =>
      matchesDeviceNameSelector(device, input.deviceName!),
    );
    return requireSingleIosDevice(matched, `device name "${input.deviceName}"`);
  }
  const bootedOrPhysical = candidates.filter((device) => device.booted || device.kind === 'device');
  return requireSingleIosDevice(bootedOrPhysical, 'booted iOS simulator or connected device');
}

function requireSingleIosDevice(
  candidates: readonly DeviceInfo[],
  description: string,
): DeviceInfo {
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length === 0) {
    throw new AppError('DEVICE_NOT_FOUND', `No iOS device matched ${description}.`);
  }
  throw new AppError(
    'INVALID_ARGS',
    `Multiple iOS devices matched ${description}; pass --udid <udid> to select one.`,
    {
      candidates: candidates.map((device) => ({
        id: device.id,
        name: device.name,
        kind: device.kind,
      })),
    },
  );
}
