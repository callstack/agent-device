import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  startAppleUsbCaptureRecording,
  usbCaptureStartError,
} from './platform-runtime-screen-recording-apple-usb-capture-host.ts';

const swiftCache = vi.hoisted(() => ({
  compileSwiftSources: vi.fn<() => Promise<string>>(),
  startSwiftHelper: vi.fn(),
}));
vi.mock('@agent-device/host-swift/swift-cache', () => swiftCache);

beforeEach(() => {
  swiftCache.compileSwiftSources.mockReset();
  swiftCache.startSwiftHelper.mockReset();
});

const HELPER_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../packages/host-swift/swift/ios-usb-capture.swift',
);

function exitedWith(exitCode: number) {
  return usbCaptureStartError({
    kind: 'exited',
    result: { stdout: '', stderr: 'helper said why', exitCode },
  });
}

/** The exit code the helper declares for each `CaptureExit` case. */
function helperExitCodes(): Record<string, number> {
  const source = fs.readFileSync(HELPER_SOURCE, 'utf8');
  const cases = source.matchAll(/^\s*case (\w+) = (\d+)$/gm);
  return Object.fromEntries([...cases].map(([, name, code]) => [name, Number(code)]));
}

test('each start failure the helper declares maps to its typed reason', () => {
  const codes = helperExitCodes();
  const expected = [
    ['deviceNotFound', 'ios_usb_capture_device_not_found', true],
    ['deviceAmbiguous', 'ios_usb_capture_device_ambiguous', false],
    ['noFrames', 'ios_usb_capture_no_frames', true],
    ['permissionDenied', 'ios_usb_capture_permission_denied', false],
    ['startBusy', 'ios_usb_capture_start_busy', true],
    ['startLockUnusable', 'ios_usb_capture_start_lock_unusable', false],
  ] as const;
  for (const [name, reason, retriable] of expected) {
    expect(codes[name], `CaptureExit.${name}`).toBeTypeOf('number');
    expect(exitedWith(codes[name]!)).toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason, retriable },
    });
  }
});

test('an exit the helper gives no reason for keeps its code and stderr', () => {
  const error = exitedWith(helperExitCodes().startFailed!);
  expect(error.message).toBe('iOS USB screen capture exited with code 8: helper said why');
  expect(error).not.toMatchObject({ details: { reason: expect.anything() } });
});

test('a helper that failed to launch keeps its own error', () => {
  const launch = new Error('spawn ENOENT');
  expect(usbCaptureStartError({ kind: 'failed', error: launch })).toBe(launch);
});

function iphone(id: string): DeviceInfo {
  return {
    platform: 'apple',
    id,
    name: 'iPhone',
    kind: 'device',
    target: 'mobile',
    appleOs: 'ios',
    iosPhysicalDeviceBackend: 'coredevice',
    booted: true,
  };
}

const HOST_MAC: DeviceInfo = {
  platform: 'apple',
  id: 'host-macos-local',
  name: 'iPhone',
  kind: 'device',
  target: 'desktop',
  appleOs: 'macos',
  booted: true,
};

async function startWithInventory(target: DeviceInfo, inventory: readonly DeviceInfo[]) {
  return await withTestDeviceInventory(
    { local: async () => inventory },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, target, '/tmp/usb-capture.mp4'),
  );
}

test('a name that a cabled and a wireless device share refuses before the helper compiles', async () => {
  const cabled = iphone('CABLED-UDID');
  const wireless = iphone('WIRELESS-UDID');

  await expect(startWithInventory(cabled, [cabled, wireless, HOST_MAC])).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: 'ios_usb_capture_device_ambiguous',
      retriable: false,
      matchingDeviceIds: ['CABLED-UDID', 'WIRELESS-UDID'],
    },
  });
  expect(swiftCache.compileSwiftSources).not.toHaveBeenCalled();
  expect(swiftCache.startSwiftHelper).not.toHaveBeenCalled();
});

test('a name that only the target device has goes on to compile the helper', async () => {
  const target = iphone('CABLED-UDID');
  const compileFailure = new Error('compile reached');
  swiftCache.compileSwiftSources.mockRejectedValue(compileFailure);

  await expect(startWithInventory(target, [target, HOST_MAC])).rejects.toBe(compileFailure);
  expect(swiftCache.startSwiftHelper).not.toHaveBeenCalled();
});
