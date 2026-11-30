import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  knownAndroidDisplayDensity,
  parseAndroidWmDensity,
  recordAndroidDisplayDensity,
} from './display-density.ts';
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

test.each([
  { name: 'another AVD on the same serial', replacement: { name: 'Pixel Tablet' } },
  { name: 'a later boot of the same AVD', replacement: { bootId: '1796070000000' } },
])('a density measured on one boot is forgotten by $name', ({ replacement }) => {
  const measured = { ...device, id: 'emulator-density-identity', bootId: '1796060000000' };
  recordAndroidDisplayDensity(measured, 2);

  expect(knownAndroidDisplayDensity(measured)).toBe(2);
  expect(knownAndroidDisplayDensity({ ...measured, ...replacement })).toBeUndefined();
  expect(knownAndroidDisplayDensity(measured)).toBeUndefined();
});
