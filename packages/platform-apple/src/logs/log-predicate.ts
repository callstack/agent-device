import type { DeviceInfo } from '@agent-device/kernel/device';
import { buildSimctlArgsForDevice } from '../core/simctl.ts';
import type { ScopedSimctlCommand } from '../core/tool-provider.ts';

function bundleIdClauses(appBundleId: string): string[] {
  const escapedBundleId = escapePredicateString(appBundleId);
  return [
    `subsystem == "${escapedBundleId}"`,
    `subsystem CONTAINS "${escapedBundleId}"`,
    `processImagePath ENDSWITH[c] "/${escapedBundleId}"`,
    `senderImagePath ENDSWITH[c] "/${escapedBundleId}"`,
  ];
}

export function buildAppleLogPredicate(appBundleId: string, executableName?: string): string {
  const clauses = bundleIdClauses(appBundleId);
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
 * Scopes history to one installed simulator app. Another installed app can share this app's
 * executable name, so the name selects no process; the install path does. Only the process image
 * is matched: embedded frameworks are often byte-identical across apps, and Unified Logging
 * resolves such an image to the first install that holds it.
 */
export function buildSimulatorAppHistoryPredicate(appBundleId: string, appPath?: string): string {
  const clauses = bundleIdClauses(appBundleId);
  if (appPath) {
    clauses.push(`processImagePath BEGINSWITH "${escapePredicateString(`${appPath}/`)}"`);
  }
  return clauses.join(' OR ');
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
