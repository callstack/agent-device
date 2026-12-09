import type { DeviceInfo } from '@agent-device/kernel/device';
import { buildSimctlArgsForDevice } from '../core/simctl.ts';
import type { ScopedSimctlCommand } from '../core/tool-provider.ts';

export function buildAppleLogPredicate(appBundleId: string, executableName?: string): string {
  const escapedBundleId = escapePredicateString(appBundleId);
  const clauses = [
    `subsystem == "${escapedBundleId}"`,
    `subsystem CONTAINS "${escapedBundleId}"`,
    `processImagePath ENDSWITH[c] "/${escapedBundleId}"`,
    `senderImagePath ENDSWITH[c] "/${escapedBundleId}"`,
  ];
  if (executableName) {
    const escapedExecutable = escapePredicateString(executableName);
    clauses.push(
      `process == "${escapedExecutable}"`,
      `processImagePath ENDSWITH[c] "/${escapedExecutable}"`,
      `senderImagePath ENDSWITH[c] "/${escapedExecutable}"`,
      `processImagePath CONTAINS[c] "/${escapedExecutable}.app/"`,
      `senderImagePath CONTAINS[c] "/${escapedExecutable}.app/"`,
    );
  }
  return clauses.join(' OR ');
}

/**
 * Scopes history to the processes of one installed simulator app. The install path is the only
 * clause: a bundle id or an executable name is shared by other apps (`com.example.shop` also
 * prefixes `com.example.shop.beta` in a `subsystem CONTAINS` match), and a sender image is shared
 * by identical embedded frameworks, which Unified Logging resolves to the first install that holds
 * them.
 */
export function buildSimulatorAppHistoryPredicate(appPath: string): string {
  return `processImagePath BEGINSWITH "${escapePredicateString(`${appPath}/`)}"`;
}

export function buildIosSimulatorLogStreamArgs(
  device: DeviceInfo,
  params: { appBundleId: string; executableName?: string },
): ScopedSimctlCommand {
  return buildSimctlArgsForDevice(device, [
    'spawn',
    device.id,
    'log',
    'stream',
    '--style',
    'compact',
    '--level',
    'info',
    '--predicate',
    buildAppleLogPredicate(params.appBundleId, params.executableName),
  ]);
}

export function buildIosDeviceConsoleLaunchArgs(deviceId: string, appBundleId: string): string[] {
  return [
    'devicectl',
    'device',
    'process',
    'launch',
    '--device',
    deviceId,
    '--console',
    '--terminate-existing',
    appBundleId,
  ];
}

function escapePredicateString(value: string): string {
  return value.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`);
}
