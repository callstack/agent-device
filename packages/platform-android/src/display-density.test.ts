import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { parseAndroidWmDensity, recordAndroidDisplayDensity } from './display-density.ts';
import { createAndroidObservationAdapter } from './observation.ts';

const device: DeviceInfo = {
  platform: 'android',
  target: 'mobile',
  id: 'emulator-density',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

function observerAnswering(exitCode: number, stdout: string) {
  const runAdb = vi.fn(async () => ({ exitCode, stdout, stderr: '' }));
  const observer = createAndroidObservationAdapter({
    runAdb,
    readSnapshotNodes: vi.fn(async () => []),
    openApp: vi.fn(async () => {}),
  });
  return { observer, runAdb };
}

test('wm density reads the override ahead of the physical density', () => {
  expect(parseAndroidWmDensity('Physical density: 420\nOverride density: 300\n')).toBe(300 / 160);
  expect(parseAndroidWmDensity('Physical density: 420\n')).toBe(2.625);
  expect(parseAndroidWmDensity('')).toBeUndefined();
  expect(parseAndroidWmDensity('Physical density: 0\n')).toBeUndefined();
});

test.each([
  { exitCode: 0, stdout: 'Physical density: 480\n', pixelDensity: 3 },
  { exitCode: 1, stdout: 'error: device offline', pixelDensity: undefined },
])('every read with no new capture asks wm density again: exit $exitCode', async (row) => {
  const { observer, runAdb } = observerAnswering(row.exitCode, row.stdout);
  const read = { measuredSince: performance.now(), deviceRead: true };

  await expect(observer.readPixelDensity(device, read)).resolves.toBe(row.pixelDensity);
  await expect(observer.readPixelDensity(device, read)).resolves.toBe(row.pixelDensity);
  expect(runAdb).toHaveBeenCalledTimes(2);
  expect(runAdb).toHaveBeenCalledWith(device, ['shell', 'wm', 'density'], { allowFailure: true });
});

test('a capture measured during the request answers; one from before it does not', async () => {
  const { observer, runAdb } = observerAnswering(1, 'unused');
  const captured = { ...device, id: 'emulator-density-window' };
  recordAndroidDisplayDensity(captured, 2);
  const startedAtMs = performance.now();

  await expect(
    observer.readPixelDensity(captured, { measuredSince: startedAtMs, deviceRead: false }),
  ).resolves.toBeUndefined();
  recordAndroidDisplayDensity(captured, 3);
  await expect(
    observer.readPixelDensity(captured, { measuredSince: startedAtMs, deviceRead: true }),
  ).resolves.toBe(3);
  expect(runAdb).not.toHaveBeenCalled();
});
