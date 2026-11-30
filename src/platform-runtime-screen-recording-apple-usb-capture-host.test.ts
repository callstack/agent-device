import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  deviceNameIsUnique,
  selectApplePhysicalDeviceRecorder,
  startAppleUsbCaptureRecording,
  UsbCaptureUnavailable,
  usbCaptureStartError,
} from './platform-runtime-screen-recording-apple-usb-capture-host.ts';

const hostRecorder = vi.hoisted(() => ({ startAppleHostRecorder: vi.fn() }));
vi.mock('./platform-runtime-screen-recording-apple-host-recorder.ts', () => hostRecorder);
vi.mock('@agent-device/host-swift/swift-cache', () => ({
  compileSwiftSources: async () => '/cache/ios-usb-capture',
  startSwiftHelper: async () => {
    throw new Error('the host recorder is faked');
  },
}));

beforeEach(() => {
  hostRecorder.startAppleHostRecorder.mockReset();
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

test('each start failure the helper declares maps to a fallback or a typed reason', () => {
  const codes = helperExitCodes();
  const fallbacks = [
    ['deviceNotFound', 'ios_usb_capture_device_not_found'],
    ['deviceAmbiguous', 'ios_usb_capture_device_name_shared'],
    ['noFrames', 'ios_usb_capture_no_frames'],
    ['permissionDenied', 'ios_usb_capture_camera_access_not_authorized'],
    ['startBusy', 'ios_usb_capture_start_busy'],
  ] as const;
  for (const [name, reason] of fallbacks) {
    expect(codes[name], `CaptureExit.${name}`).toBeTypeOf('number');
    const error = exitedWith(codes[name]!);
    expect(error).toBeInstanceOf(UsbCaptureUnavailable);
    expect(error).toMatchObject({ reason });
  }
  expect(exitedWith(codes.startLockUnusable!)).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'ios_usb_capture_start_lock_unusable', retriable: false },
  });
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

/** IORegistry output with one USB device per serial number. */
function usbRegistry(serials: readonly string[]): string {
  return serials.map((serial) => `+-o iPhone\n    "USB Serial Number" = "${serial}"\n`).join('');
}

async function selectWith(target: DeviceInfo, usbSerials: readonly string[]) {
  return await withCommandExecutorOverride(
    async (command) => {
      expect(command).toBe('/usr/sbin/ioreg');
      return { stdout: usbRegistry(usbSerials), stderr: '', exitCode: 0 };
    },
    async () => await selectApplePhysicalDeviceRecorder(target),
  );
}

test('an iPhone on a USB cable of this host selects USB capture', async () => {
  await expect(
    selectWith(iphone('00008130-001824261190001C'), ['7423J07', '00008130001824261190001C']),
  ).resolves.toBe('usb-capture');
});

test('an iPhone on no USB cable of this host selects the runner', async () => {
  await expect(
    selectWith(iphone('00008110-000A796C1104801E'), ['00008130001824261190001C']),
  ).resolves.toBe('runner');
});

async function uniqueIn(target: DeviceInfo, inventory: readonly DeviceInfo[]) {
  return await withTestDeviceInventory(
    { local: async () => inventory },
    async () => await deviceNameIsUnique(target),
  );
}

test('a name that a cabled and a wireless device share is not unique', async () => {
  const cabled = iphone('00008130-001824261190001C');
  const wireless = iphone('00008110-000A796C1104801E');
  await expect(uniqueIn(cabled, [cabled, wireless, HOST_MAC])).resolves.toBe(false);
  await expect(uniqueIn(cabled, [cabled, HOST_MAC])).resolves.toBe(true);
  await expect(uniqueIn(cabled, [wireless])).resolves.toBe(false);
});

test('a capture whose name the inventory shows twice is discarded so the runner records', async () => {
  const cabled = iphone('00008130-001824261190001C');
  const wireless = iphone('00008110-000A796C1104801E');
  const terminate = vi.fn(async () => {});
  hostRecorder.startAppleHostRecorder.mockResolvedValue({
    markers: [],
    wait: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
    terminate,
  });
  const started = await withTestDeviceInventory(
    { local: async () => [cabled, wireless] },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  expect(started).toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_name_shared',
  });
  expect(terminate).toHaveBeenCalledOnce();
});

test('a capture whose name only the target has is kept', async () => {
  // Another device than the test above, whose capture closed and so waits out its settle time.
  const cabled = iphone('00008120-000C1D2E3F40001E');
  const process = {
    markers: [],
    wait: new Promise<never>(() => {}),
    terminate: vi.fn(async () => {}),
  };
  hostRecorder.startAppleHostRecorder.mockResolvedValue(process);
  const started = await withTestDeviceInventory(
    { local: async () => [cabled] },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  expect(started).toEqual({ status: 'recording', process });
  expect(process.terminate).not.toHaveBeenCalled();
});

test('a helper that cannot record answers without waiting for the inventory', async () => {
  const cabled = iphone('00008101-000A1B2C3D4E001E');
  const inventory = vi.fn(() => new Promise<never>(() => {}));
  hostRecorder.startAppleHostRecorder.mockRejectedValueOnce(
    new UsbCaptureUnavailable(
      'ios_usb_capture_camera_access_not_authorized',
      'macOS camera access is not authorized',
    ),
  );
  const unavailable = withTestDeviceInventory(
    { local: inventory },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  await expect(unavailable).resolves.toEqual({
    status: 'unavailable',
    reason: 'ios_usb_capture_camera_access_not_authorized',
    message: 'macOS camera access is not authorized',
  });

  const failure = new Error('the capture session refused the device');
  hostRecorder.startAppleHostRecorder.mockRejectedValueOnce(failure);
  await expect(
    withTestDeviceInventory(
      { local: inventory },
      async () =>
        await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
    ),
  ).rejects.toBe(failure);
});

test('two capture sources with the device name fall back to the runner without the inventory', async () => {
  const cabled = iphone('00008103-000B2C3D4E5F001E');
  hostRecorder.startAppleHostRecorder.mockImplementationOnce(
    async ({ startError }: { startError: typeof usbCaptureStartError }) => {
      throw startError({
        kind: 'exited',
        result: { stdout: '', stderr: '2 USB capture devices are named iPhone', exitCode: 4 },
      });
    },
  );
  const started = withTestDeviceInventory(
    { local: () => new Promise<never>(() => {}) },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  await expect(started).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_name_shared',
  });
});
