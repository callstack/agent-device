import fs from 'node:fs';
import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { ALERT_NOT_FOUND_RUNNER_CODE } from '@agent-device/contracts/alert-contract';
import { AppError } from '@agent-device/kernel/errors';

/** The prompt a session app's own launch URL raises. */
export const CONFIRMATION = {
  message: 'Open in “Example App”?',
  items: ['Cancel', 'Open'],
  launchConfirmationPrompt: true,
};

/** The runner's typed absence: `alert get` looked once and found no alert. */
export function alertNotFound(): AppError {
  return new AppError('COMMAND_FAILED', 'alert not found', {
    runnerErrorCode: ALERT_NOT_FOUND_RUNNER_CODE,
  });
}

/** `device` in its own simulator set, whose LaunchServices record maps each scheme to its approved app. */
export function simulatorApproving(
  device: DeviceInfo,
  approvals: Readonly<Record<string, string>>,
): DeviceInfo {
  const simulatorSetPath = mkdtempForTestSync('agent-device-scheme-approval-');
  const preferences = path.join(simulatorSetPath, device.id, 'data/Library/Preferences');
  fs.mkdirSync(preferences, { recursive: true });
  const body = Object.entries(approvals)
    .map(
      ([scheme, appBundleId]) =>
        `<key>com.apple.CoreSimulator.CoreSimulatorBridge--&gt;${scheme}</key><string>${appBundleId}</string>`,
    )
    .join('');
  fs.writeFileSync(
    path.join(preferences, 'com.apple.launchservices.schemeapproval.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${body}</dict></plist>`,
  );
  return { ...device, simulatorSetPath };
}
