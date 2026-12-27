import { expect, test, vi } from 'vitest';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { bindAndroidAdbHostStub } from './adb-host.fixtures.ts';
import { createAndroidPortReverseManager, withAndroidAdbProvider } from './adb-executor.ts';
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

test.each([
  { listed: '', reason: 'android-localhost-reverse-failed', phase: 'metro-reverse' },
  { listed: 'host tcp:8085 tcp:9000', reason: 'android_port_reverse_rebind_refused' },
])('types a failed Metro reverse as $reason', async ({ listed, reason, phase }) => {
  bindAndroidAdbHostStub();
  const device = { platform: 'android', id: 'target', name: 'Android', kind: 'device' } as const;
  const exec = async (args: readonly string[]) =>
    args[1] === '--list'
      ? { exitCode: 0, stdout: listed, stderr: '' }
      : { exitCode: 1, stdout: '', stderr: 'error: device offline' };
  const failure = await withAndroidAdbProvider({ exec }, { serial: device.id }, () =>
    forwardAndroidMetro(device, 8085),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: 'COMMAND_FAILED', details: { reason } });
  if (!phase) return expect(failure).not.toHaveProperty('details.phase');
  expect(failure).toMatchObject({
    message: 'Failed to ensure Android port reverse tcp:8085',
    details: { phase, adbFailure: 'device_offline', exitCode: 1, hint: expect.any(String) },
  });
});

const mapping = { local: 'tcp:8085', remote: 'tcp:8085', ownerId: 'session' } as const;
test.each(['tcp:8085', 'tcp:9000'])(
  'a refused no-rebind borrows only an identical mapping (%s)',
  async (remote) => {
    const exec = vi.fn(async (args: readonly string[]) => ({
      exitCode: args[1] === '--list' ? 0 : 1,
      stdout: `host tcp:8085 ${remote}`,
      stderr: '',
    }));
    const manager = createAndroidPortReverseManager(exec);
    const acquire = manager.acquire(mapping);
    if (remote === mapping.remote) await (await acquire)();
    else
      await expect(acquire).rejects.toMatchObject({
        details: { reason: 'android_port_reverse_rebind_refused' },
      });
    expect(exec.mock.calls.map(([args]) => args)).toEqual([
      ['reverse', '--no-rebind', 'tcp:8085', 'tcp:8085'],
      ['reverse', '--list'],
    ]);
  },
);

test('inspection failure retains ownership for retry and never guesses absence', async () => {
  let offline = true;
  const exec = vi.fn(async (args: readonly string[]) => ({
    exitCode: args[1] === '--list' && offline ? 1 : 0,
    stdout: 'host tcp:8085 tcp:8085',
    stderr: '',
  }));
  const release = await createAndroidPortReverseManager(exec).acquire(mapping);
  await expect(release()).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(exec).toHaveBeenCalledTimes(2);
  offline = false;
  await release();
  await release();
  expect(exec.mock.calls.map(([args]) => args[1])).toEqual([
    '--no-rebind',
    '--list',
    '--list',
    '--remove',
  ]);
});
