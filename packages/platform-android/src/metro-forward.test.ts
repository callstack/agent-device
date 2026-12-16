import { expect, test, vi } from 'vitest';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { bindAndroidAdbHostStub } from './adb-host.fixtures.ts';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { prepareAndroidMetro, forwardAndroidMetro } from './metro-forward.ts';

test.each(['device', 'emulator'] as const)(
  'forwards only the selected %s port and targets the Expo client when installed',
  async (kind) => {
    bindAndroidAdbHostStub();
    const device = {
      platform: 'android',
      target: 'mobile',
      id: 'target',
      name: 'Android',
      kind,
    } as const;
    const calls: (readonly string[])[] = [];
    let replaced = false;
    const exec = async (args: readonly string[]) => {
      calls.push(args);
      const stdout =
        args[0] === 'shell'
          ? kind === 'device'
            ? ''
            : 'Scheme: "exp+demo"'
          : replaced
            ? 'host tcp:8085 tcp:9000'
            : 'host tcp:8085 tcp:8085\nhost tcp:7777 tcp:7777';
      return { exitCode: 0, stdout, stderr: '' };
    };
    let close: (() => Promise<void>) | undefined;
    const input: OpenApplicationInput = {
      positionals: ['com.demo'],
      appBundleId: 'com.demo',
      target: 'com.demo',
      surface: 'app',
      hasExistingSession: false,
      relaunch: false,
      enableTestIme: false,
      prewarmRunnerBeforeOpen: false,
      stateDir: '/state',
      execution: {},
      runtimeHints: { values: { metroHost: 'localhost', metroPort: '8085' }, apply: vi.fn() },
    };
    const manual = await withAndroidAdbProvider({ exec }, { serial: device.id }, () =>
      prepareAndroidMetro(device, input),
    );
    expect(calls).toEqual([['shell', 'dumpsys', 'package', 'com.demo']]);
    calls.length = 0;
    const launch = await withAndroidAdbProvider({ exec }, { serial: device.id }, async () => {
      close = await forwardAndroidMetro(device, 8085);
      return prepareAndroidMetro(device, input);
    });
    expect(manual).toEqual(launch);
    expect(calls[0]).toEqual(['reverse', '--no-rebind', 'tcp:8085', 'tcp:8085']);
    if (kind === 'emulator') {
      expect(launch.positionals).toEqual([
        'com.demo',
        'exp+demo://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8085&disableAutoLaunch=1',
      ]);
      expect(launch.runtimeHints).toBeUndefined();
    } else
      expect(launch.runtimeHints?.values).toEqual({ metroHost: 'localhost', metroPort: '8085' });
    replaced = kind === 'device';
    await close?.();
    expect(calls.filter((args) => args[1] === '--remove')).toEqual(
      replaced ? [] : [['reverse', '--remove', 'tcp:8085']],
    );
  },
);
