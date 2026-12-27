import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createProviderHostCapabilities } from './provider-plugin-host-capabilities.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'localfilesystem:/lease-device',
  name: 'Leased Android phone',
  kind: 'device',
  target: 'mobile',
  booted: true,
};

// Any unscoped operation must fail instead of reaching a device through host adb.
vi.mock('@agent-device/host-kit/command', async (original) => ({
  ...(await original<typeof import('@agent-device/host-kit/command')>()),
  runCmd: async () => {
    throw new Error('Host ADB must not run');
  },
}));

test('a lease interactor writes settings through the lease ADB only', async () => {
  const android = await createProviderHostCapabilities({
    env: process.env,
    cwd: process.cwd(),
  }).loadAndroid();
  const calls: string[] = [];
  const interactor = android.createLeaseInteractor(device, {
    exec: async (args) => {
      calls.push(args.join(' '));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await interactor.setSetting('appearance', 'dark');
  await interactor.setSetting('location', 'off');

  expect(calls).toEqual([
    'shell cmd uimode night yes',
    'shell settings put secure location_mode 0',
  ]);
  await expect(
    interactor.setSetting('location', 'set', undefined, { latitude: 1, longitude: 2 }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  expect(calls).toHaveLength(2);
});

test('cancelling a lease request interrupts the Android locale probe', async () => {
  const android = await createProviderHostCapabilities({
    env: process.env,
    cwd: process.cwd(),
  }).loadAndroid();
  const controller = new AbortController();
  const cancelled = new Error('request cancelled');
  const interactor = android.createLeaseInteractor(
    device,
    {
      exec: async (args, options) => {
        expect(args).toEqual(['shell', 'getprop', 'ro.build.version.sdk']);
        controller.abort(cancelled);
        options?.signal?.throwIfAborted();
        throw new Error('The locale probe missed the request cancellation');
      },
    },
    { signal: controller.signal },
  );
  await expect(interactor.setSetting('locale', 'fr-FR')).rejects.toBe(cancelled);
});
