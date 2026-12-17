import { expect, test, vi } from 'vitest';
import { mkdtempForTest } from '@agent-device/test-kit';
import type { AndroidScreenRecordingTransport } from '@agent-device/contracts/screen-recording-runtime-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createProviderHostCapabilities } from './provider-plugin-host-capabilities.ts';
import { createAndroidScreenRecordingTransport } from './platform-runtime-screen-recording-android-host.ts';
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

test('lease captures keep the lease ADB for steps after the binding request', async () => {
  const hostEnvironment = { env: process.env, cwd: process.cwd() };
  const android = await createProviderHostCapabilities(hostEnvironment).loadAndroid();
  const sessionsDir = await mkdtempForTest('lease-captures-');
  const calls: string[] = [];
  let connected = true;
  const adb = {
    exec: async (args: readonly string[]) => {
      calls.push(args.join(' '));
      if (!connected)
        return { stdout: '', stderr: 'error: no devices/emulators found', exitCode: 1 };
      const stdout = args.includes('pidof') ? '123\n' : 'ok\n';
      return { stdout, stderr: '', exitCode: 0 };
    },
    spawn: vi.fn(),
  };
  let transport: AndroidScreenRecordingTransport | undefined;
  const runtimeHost = {
    screenRecording: {
      android: {
        resolve: async (target: DeviceInfo) =>
          (transport = await createAndroidScreenRecordingTransport(target, hostEnvironment)),
      },
    },
    processTransports: {
      resolve: async (target: DeviceInfo) =>
        await resolveAndroidAppLogProcessTransport(
          sessionsDir,
          target,
          { mode: 'local' },
          process.env,
        ),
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

  const captures = await android.bindCaptures(
    adb,
    runtimeHost,
    providerRuntimeOwner('adc', 'default'),
    { device, intent: { kind: 'ordinary' }, scope },
  );
  await expect(captures.appLogDoctor({ appBundleId: 'com.example.app' })).resolves.toMatchObject({
    checks: { adbAvailable: true, androidPidVisible: true },
  });
  expect(transport?.mode).toBe('transport-composed');
  // A recording stops, pulls and cleans up in later requests, outside the scope it was bound in.
  await expect(transport?.exists('/sdcard/clip.mp4')).resolves.toBe(true);
  await transport?.pullPlayable({ remotePath: '/sdcard/clip.mp4', outputPath: '/tmp/clip.mp4' });

  // A lost lease connection reads as an unavailable device, which recovery reports as
  // `owner-unavailable`; nothing falls back to host adb.
  connected = false;
  await expect(transport?.readManifest('/sdcard/manifest.json')).resolves.toMatchObject({
    status: 'unavailable',
  });

  expect(calls).toEqual([
    'shell echo ok',
    'shell pidof com.example.app',
    'shell test -e /sdcard/clip.mp4',
    'pull /sdcard/clip.mp4 /tmp/clip.mp4',
    'shell test -e /sdcard/manifest.json',
  ]);
});
