import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { limrunRuntimeDependencies } from './provider-plugin-host-capabilities.fixtures.ts';
import { createAndroidToolHost } from './platform-runtime-android-tool-host.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'limrun:android:push-test',
  name: 'Limrun Android',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};

// Any unscoped operation must fail instead of accidentally reaching a local device.
vi.mock('@agent-device/host-kit/command', async (original) => ({
  ...(await original<typeof import('@agent-device/host-kit/command')>()),
  runCmd: async () => {
    throw new Error('Local ADB must not run');
  },
}));

test('Limrun Android push sends the shared broadcast through the provider ADB', async () => {
  const dependencies = await limrunRuntimeDependencies({ env: process.env, cwd: process.cwd() });
  const calls: string[][] = [];
  const operations = await dependencies.android.bindDeployment(
    device,
    {
      exec: async (args) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: 'Broadcast completed: result=0', stderr: '' };
      },
    },
    {
      host: { androidTools: createAndroidToolHost() } as unknown as PlatformRuntimeHost,
      signal: new AbortController().signal,
      install: async () => {
        throw new Error('Unexpected install');
      },
    },
  );

  await expect(
    operations.sendPushNotification!({
      appId: 'com.example.app',
      payload: {
        action: 'com.example.PUSH',
        receiver: 'com.example.app/.PushReceiver',
        extras: { title: "it's here", badge: 3, silent: false },
      },
    }),
  ).resolves.toEqual({ action: 'com.example.PUSH', extrasCount: 3 });
  // The shared encoder quotes each shell word, so the remote shell keeps the apostrophe.
  expect(calls).toEqual([
    [
      'shell',
      'am',
      'broadcast',
      '-a',
      'com.example.PUSH',
      '-p',
      'com.example.app',
      '-n',
      'com.example.app/.PushReceiver',
      '--es',
      'title',
      String.raw`'it'\''s here'`,
      '--ei',
      'badge',
      '3',
      '--ez',
      'silent',
      'false',
    ],
  ]);
});
