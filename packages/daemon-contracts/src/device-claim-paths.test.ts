import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { deviceClaimFilePath } from '@agent-device/test-kit';
import {
  claimFileNameMatchesDeviceSelector,
  deviceClaimFileName,
  resolveDeviceClaimPath,
} from './device-claim-paths.ts';

const DEVICE_KEYS = ['local:android:none:emulator-5554', 'local:ios:ios:ABCD-1234'];

test('the claim file path test-kit restates matches the production resolver', () => {
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', '');
  for (const key of DEVICE_KEYS) {
    expect(deviceClaimFilePath(key)).toBe(resolveDeviceClaimPath(key, process.env));
  }
});

test('the restated path follows the claims directory override like the resolver', () => {
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', path.join(path.sep, 'tmp', 'agent-device-claims-override'));
  for (const key of DEVICE_KEYS) {
    expect(deviceClaimFilePath(key)).toBe(resolveDeviceClaimPath(key, process.env));
    expect(path.isAbsolute(deviceClaimFilePath(key))).toBe(true);
  }
});

test('claimFileNameMatchesDeviceSelector matches canonical hashes and excludes unrelated files', () => {
  const androidFile = deviceClaimFileName('local:android:none:emulator-5554');
  const macHostFile = deviceClaimFileName('local:apple:macos:host-mac');
  const webHostFile = deviceClaimFileName('local:web:none:chrome');
  const iosFile = deviceClaimFileName('local:apple:ios:SIM-1');

  expect(claimFileNameMatchesDeviceSelector(androidFile, 'emulator-5554', undefined)).toBe(true);
  expect(claimFileNameMatchesDeviceSelector(androidFile, 'emulator-5554', 'android')).toBe(true);
  expect(claimFileNameMatchesDeviceSelector(androidFile, 'emulator-5554', 'ios')).toBe(false);
  expect(claimFileNameMatchesDeviceSelector(androidFile, 'emulator-9999', 'android')).toBe(false);
  expect(claimFileNameMatchesDeviceSelector('corrupt.json', 'emulator-5554', 'android')).toBe(
    false,
  );

  expect(claimFileNameMatchesDeviceSelector(iosFile, 'SIM-1', 'ios')).toBe(true);
  expect(claimFileNameMatchesDeviceSelector(iosFile, 'SIM-1', 'apple')).toBe(true);
  expect(claimFileNameMatchesDeviceSelector(iosFile, 'SIM-1', 'macos')).toBe(false);

  // An undecodable host claim also blocks an app or web-session device on that host.
  expect(
    claimFileNameMatchesDeviceSelector(macHostFile, 'host-mac:app:com.Example.App', 'macos'),
  ).toBe(true);
  expect(claimFileNameMatchesDeviceSelector(webHostFile, 'chrome:session:p_checkout', 'web')).toBe(
    true,
  );
  expect(
    claimFileNameMatchesDeviceSelector(webHostFile, 'chrome:session:p_checkout', 'macos'),
  ).toBe(false);
});
