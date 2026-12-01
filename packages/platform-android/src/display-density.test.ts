import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  createAndroidDensityScope,
  parseAndroidWmDensity,
  recordAndroidDisplayDensity,
} from './display-density.ts';
import { createAndroidObservationAdapter } from './observation.ts';

const device: DeviceInfo = {
  platform: 'android',
  target: 'mobile',
  id: 'emulator-density',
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
  { exitCode: 0, stdout: 'Physical density: 480\n', pixelDensity: 3 },
  { exitCode: 1, stdout: 'error: device offline', pixelDensity: undefined },
])('every read asks wm density again: exit $exitCode', async (row) => {
  const runAdb = vi.fn(async () => ({ exitCode: row.exitCode, stdout: row.stdout, stderr: '' }));
  const observer = createAndroidObservationAdapter({
    runAdb,
    readSnapshotNodes: vi.fn(async () => []),
    openApp: vi.fn(async () => {}),
  });

  await expect(observer.readPixelDensity(device, { timeoutMs: 5_000 })).resolves.toBe(
    row.pixelDensity,
  );
  await expect(observer.readPixelDensity(device, { timeoutMs: 5_000 })).resolves.toBe(
    row.pixelDensity,
  );
  expect(runAdb).toHaveBeenCalledTimes(2);
  expect(runAdb).toHaveBeenCalledWith(device, ['shell', 'wm', 'density'], {
    allowFailure: true,
    timeoutMs: 5_000,
    signal: undefined,
  });
});

test('a scope sees only the densities its own captures measured, even when scopes overlap', async () => {
  const first = createAndroidDensityScope();
  const second = createAndroidDensityScope();
  let releaseFirst = () => {};
  const firstWaits = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  recordAndroidDisplayDensity(device, 4);

  const running = first.run(async () => {
    recordAndroidDisplayDensity(device, 2);
    await firstWaits;
  });
  await second.run(async () => recordAndroidDisplayDensity(device, 3));
  releaseFirst();
  await running;

  expect(first.measured(device)).toBe(2);
  expect(second.measured(device)).toBe(3);
  expect(createAndroidDensityScope().measured(device)).toBeUndefined();
});

test('a scope opened inside another keeps its captures from the outer scope', async () => {
  const outer = createAndroidDensityScope();
  const inner = createAndroidDensityScope();

  await outer.run(async () => {
    recordAndroidDisplayDensity(device, 2);
    await inner.run(async () => recordAndroidDisplayDensity(device, 3));
  });

  expect(outer.measured(device)).toBe(2);
  expect(inner.measured(device)).toBe(3);
});
