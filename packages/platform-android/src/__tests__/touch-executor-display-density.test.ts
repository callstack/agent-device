import { expect, test } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import './test-utils/android-host-test-setup.ts';
import { withAndroidAdbProvider } from '../adb-provider-scope.ts';
import { parseAndroidWmDensity, readAndroidDisplayDensity } from '../touch-executor.ts';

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
])(
  'the read goes through the adb route in scope, bounded: exit $exitCode',
  async ({ exitCode, stdout, pixelDensity }) => {
    const calls: Array<{ args: readonly string[]; timeoutMs?: number }> = [];
    const provider = {
      exec: async (args: readonly string[], options?: { timeoutMs?: number }) => {
        calls.push({ args, timeoutMs: options?.timeoutMs });
        return { exitCode, stdout, stderr: '' };
      },
    };

    const read = await withAndroidAdbProvider(provider, { serial: device.id }, async () =>
      readAndroidDisplayDensity(device),
    );

    expect(read).toBe(pixelDensity);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.join(' ')).toContain('wm density');
    expect(calls[0]?.timeoutMs).toBe(5_000);
  },
);
