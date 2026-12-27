import { expect, test, vi } from 'vitest';
import { mkdtempForTest } from '@agent-device/test-kit';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createProviderHostCapabilities } from './provider-plugin-host-capabilities.ts';
import { resolveAndroidAppLogProcessTransport } from './platform-runtime-app-log-android-transport.ts';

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

test('lease app logs answer through the lease ADB, and refuse once it is gone', async () => {
  const hostEnvironment = { env: process.env, cwd: process.cwd() };
  const android = await createProviderHostCapabilities(hostEnvironment).loadAndroid();
  const sessionsDir = await mkdtempForTest('lease-app-logs-');
  const calls: string[] = [];
  let connected = true;
  const adb = {
    exec: async (args: readonly string[]) => {
      calls.push(args.join(' '));
      // A released lease refuses every call with its typed closed-connection reason.
      if (!connected)
        throw Object.assign(new Error('The lease is closed.'), {
          code: 'DEVICE_NOT_FOUND',
          details: { reason: 'lease-connection-closed' },
        });
      const stdout = args.includes('pidof') ? '123\n' : 'ok\n';
      return { stdout, stderr: '', exitCode: 0 };
    },
    spawn: vi.fn(),
  };
  const runtimeHost = {
    processTransports: {
      resolve: async (target: DeviceInfo) =>
        await resolveAndroidAppLogProcessTransport(
          sessionsDir,
          target,
          { mode: 'local' },
          process.env,
        ),
    },
    artifacts: {
      resolveSession: () => ({
        outputPath: `${sessionsDir}/app.log`,
        pidPath: `${sessionsDir}/app-log.pid`,
      }),
    },
    commands: {
      run: async () => {
        throw new Error('Host ADB must not run');
      },
    },
  } as unknown as PlatformRuntimeHost;
  const scope = {
    signal: new AbortController().signal,
    diagnostics: { emit: vi.fn() },
    progress: { report: vi.fn() },
  };

  const logs = await android.bindAppLogs(adb, runtimeHost, providerRuntimeOwner('adc', 'default'), {
    device,
    intent: { kind: 'ordinary' },
    scope,
  });
  await expect(logs.appLogDoctor({ appBundleId: 'com.example.app' })).resolves.toMatchObject({
    checks: { adbAvailable: true, androidPidVisible: true },
  });

  connected = false;
  await expect(logs.appLogDoctor({ appBundleId: 'com.example.app' })).resolves.toMatchObject({
    checks: { adbAvailable: false },
  });
  await expect(
    logs.appLogStart({
      sessionId: 'session-1',
      lifetimeId: 'lifetime-1',
      appBundleId: 'com.example.app',
      outputPath: `${sessionsDir}/app.log`,
      pidPath: `${sessionsDir}/app-log.pid`,
      fence: { token: 'fence', generation: 1 },
    }),
  ).rejects.toMatchObject({ details: { reason: 'owner-unavailable' } });

  expect(adb.spawn).not.toHaveBeenCalled();
  expect(calls.every((call) => call.startsWith('shell '))).toBe(true);
  expect(calls.slice(0, 2)).toEqual(['shell echo ok', 'shell pidof com.example.app']);
  expect(calls.at(-1)).toBe('shell date +%s.%N');
});
