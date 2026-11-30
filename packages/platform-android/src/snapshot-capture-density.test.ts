import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { parseAndroidWmDensity } from './snapshot-capture.ts';
import { createAndroidObservationAdapter } from './observation.ts';
import { createAndroidShutdownRuntime } from './shutdown/runtime.ts';

const device: DeviceInfo = {
  platform: 'android',
  target: 'mobile',
  id: 'emulator-density-unread',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

test('wm density reads the override ahead of the physical density', () => {
  expect(parseAndroidWmDensity('Physical density: 420\nOverride density: 300\n')).toBe(300 / 160);
  expect(parseAndroidWmDensity('Physical density: 420\n')).toBe(2.625);
  expect(parseAndroidWmDensity('')).toBeUndefined();
  expect(parseAndroidWmDensity('Physical density: 0\n')).toBeUndefined();
});

test.each([
  { stdout: 'Physical density: 420\n', pixelDensity: 2.625 },
  { stdout: 'Physical density: 420\nOverride density: 480\n', pixelDensity: 3 },
])(
  'a wm density read answers $pixelDensity and is not repeated',
  async ({ stdout, pixelDensity }) => {
    const read = { ...device, id: `emulator-density-read-${pixelDensity}` };
    const runAdb = vi.fn(async () => ({ exitCode: 0, stdout, stderr: '' }));
    const observer = createAndroidObservationAdapter({
      runAdb,
      readSnapshotNodes: vi.fn(async () => []),
      openApp: vi.fn(async () => {}),
    });

    await expect(observer.readPixelDensity(read)).resolves.toBe(pixelDensity);
    await expect(observer.readPixelDensity(read, { deviceRead: false })).resolves.toBe(
      pixelDensity,
    );
    expect(runAdb).toHaveBeenCalledTimes(1);
    expect(runAdb).toHaveBeenCalledWith(read, ['shell', 'wm', 'density'], { allowFailure: true });
  },
);

test('a shutdown forgets the density, since another emulator can come up on the serial', async () => {
  const stopped = { ...device, id: 'emulator-density-shutdown', booted: false };
  const observer = createAndroidObservationAdapter({
    runAdb: vi.fn(async () => ({ exitCode: 0, stdout: 'Physical density: 420\n', stderr: '' })),
    readSnapshotNodes: vi.fn(async () => []),
    openApp: vi.fn(async () => {}),
  });
  await observer.readPixelDensity(stopped);

  await createAndroidShutdownRuntime({
    commands: { which: async () => 'adb', run: vi.fn() },
    stateDir: '/tmp/agent-device-density-shutdown',
  }).shutdownTarget(stopped, new AbortController().signal);

  await expect(observer.readPixelDensity(stopped, { deviceRead: false })).resolves.toBeUndefined();
});

test('a failed wm density read answers nothing', async () => {
  const observer = createAndroidObservationAdapter({
    runAdb: vi.fn(async () => ({ exitCode: 1, stdout: 'error: device offline', stderr: '' })),
    readSnapshotNodes: vi.fn(async () => []),
    openApp: vi.fn(async () => {}),
  });

  await expect(observer.readPixelDensity(device)).resolves.toBeUndefined();
});

test('a provider device answers with the density its provider reported, and no adb read', async () => {
  const runAdb = vi.fn(async () => ({
    exitCode: 0,
    stdout: 'Physical density: 480\n',
    stderr: '',
  }));
  const observer = createAndroidObservationAdapter({
    runAdb,
    readSnapshotNodes: vi.fn(async () => []),
    openApp: vi.fn(async () => {}),
  });

  await expect(
    observer.readPixelDensity(
      { ...device, id: 'webdriver:android:1', pixelDensity: 2.75 },
      {
        deviceRead: false,
      },
    ),
  ).resolves.toBe(2.75);
  await expect(
    observer.readPixelDensity({ ...device, id: 'webdriver:android:2' }, { deviceRead: false }),
  ).resolves.toBeUndefined();
  expect(runAdb).not.toHaveBeenCalled();
});
