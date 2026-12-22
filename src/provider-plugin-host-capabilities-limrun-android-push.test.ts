import { expect, test, vi } from 'vitest';
import { createLimrunRuntime } from '@agent-device/limrun/runtime';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { runCmd } from '@agent-device/host-kit/command';
import { limrunRuntimeDependencies } from './provider-plugin-host-capabilities.fixtures.ts';
import { createAndroidToolHost } from './platform-runtime-android-tool-host.ts';

// The daemon's own composition: the provider runtime over the host adapters the daemon builds,
// with the Limrun SDK and the host `adb` replaced at their edges.
vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmd: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
}));

vi.mock('@limrun/api', () => ({
  default: class MockLimrun {
    readonly androidInstances = {
      create: vi.fn(async () => ({
        metadata: { id: 'android-instance-1' },
        status: {
          token: 'instance-token',
          apiUrl: 'https://android.example',
          adbWebSocketUrl: 'wss://adb.example',
        },
      })),
      list: vi.fn(async () => ({ getPaginatedItems: () => [] })),
      delete: vi.fn(async () => undefined),
    };
  },
}));

vi.mock('@limrun/api/instance-client', () => ({
  createInstanceClient: vi.fn(async () => ({ disconnect: vi.fn() })),
}));
// The session raises its ADB tunnel itself and publishes it with a host `adb connect`.
vi.mock('@limrun/api/tunnel', () => ({
  startTcpTunnel: vi.fn(async () => ({
    address: { address: '127.0.0.1', port: 62_001 },
    close: vi.fn(),
  })),
}));

const lease: DeviceLease = {
  leaseId: 'lease-android',
  tenantId: 'team-a',
  runId: 'run-a',
  backend: 'android-instance',
  leaseProvider: 'limrun',
  createdAt: 1,
  heartbeatAt: 1,
  expiresAt: 60_001,
};

test('Limrun Android admits push and sends the broadcast through the session ADB tunnel', async () => {
  const registration = createLimrunRuntime(
    { apiKey: 'lim_test_key' },
    await limrunRuntimeDependencies({ env: process.env, cwd: process.cwd() }),
    { includePlatformModule: true },
  );
  // Push reads only the Android tools; any other facet a push reached would throw here.
  const unused = async () => {
    throw new Error('Push must not reach this host facet');
  };
  const host = {
    androidTools: createAndroidToolHost(),
    snapshot: { presentIosAcquisition: unused },
  } as unknown as PlatformRuntimeHost;
  try {
    const device = (await registration.runtime.leaseLifecycle.allocate!(lease))!
      .device as DeviceInfo;
    const owner = await registration.platformModule.loadRuntime(host);
    expect((await owner.inspectFacts(device)).operations.sendPushNotification).toEqual({
      available: true,
    });
    const binding = await owner.bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    await expect(
      binding.operations.sendPushNotification!({
        appId: 'com.example.app',
        payload: {
          action: 'com.example.PUSH',
          receiver: 'com.example.app/.PushReceiver',
          extras: { title: "it's here", badge: 3, silent: false },
        },
      }),
    ).resolves.toEqual({ action: 'com.example.PUSH', extrasCount: 3 });
    // The shared encoder quotes each shell word, so the remote shell keeps the apostrophe.
    expect(
      vi.mocked(runCmd).mock.calls.filter(([, args]) => (args as string[]).includes('broadcast')),
    ).toEqual([
      [
        'adb',
        [
          '-s',
          '127.0.0.1:62001',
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
        expect.anything(),
      ],
    ]);
  } finally {
    await registration.runtime.shutdown();
  }
});
