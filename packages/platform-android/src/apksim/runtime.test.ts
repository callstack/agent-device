import { expect, test, vi } from 'vitest';
import { androidRuntimeHost, bindOrdinary } from '../runtime.fixtures.ts';
import { createAndroidPlatformRuntime } from '../runtime.ts';

test('apksim binds only native capabilities without probing adb or the recorder', async () => {
  const runtime = createAndroidPlatformRuntime(
    androidRuntimeHost({
      androidTools: {
        probeClipboardShellSupport: async () => {
          throw new Error('adb');
        },
      },
      screenRecording: undefined,
    }),
  );
  const device = { platform: 'android', kind: 'simulator', id: 'apksim:lab', name: 'lab' } as const;
  const facts = await runtime.inspectFacts(device);
  const binding = await bindOrdinary(runtime, device);
  expect(binding.facts).toEqual(facts);
  const admitted = Object.entries(facts.operations)
    .filter(([, fact]) => fact.available)
    .map(([key]) => key)
    .sort();
  expect(Object.keys(binding.operations).sort()).toEqual(admitted);
  expect(facts.operations.screenRecordingStart.available).toBe(false);
  expect(facts.operations.keyboardStatus.available).toBe(true);
  expect(facts.operations.keyboardDismiss.available).toBe(true);
  expect(facts.operations.keyboardEnter.available).toBe(true);
  expect(facts.operations.setSetting.available).toBe(false);
  await expect(
    binding.operations.resolveOpenTarget?.({ target: 'dev.example', surface: 'app' }),
  ).resolves.toEqual({ appBundleId: 'dev.example' });
  await binding[Symbol.asyncDispose]();
  await runtime.shutdown();
});

test('request disposal preserves the owned instance and relaunch checks for a foreign socket', async () => {
  const { ApksimProcesses } = await import('./lifecycle.ts');
  const packages = await import('./packages.ts');
  const processes = ApksimProcesses.prototype;
  const device = {
    platform: 'android',
    kind: 'simulator',
    id: 'apksim:trial',
    name: 'trial',
  } as const;
  const name = 'dev.example';
  const input = {
    target: name,
    positionals: [name],
    appBundleId: name,
    surface: 'app',
    hasExistingSession: true,
    relaunch: false,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/state',
    execution: {},
  } as const;
  const runtime = createAndroidPlatformRuntime(androidRuntimeHost());
  const owns = vi.spyOn(processes, 'owns').mockReturnValue(true);
  const stop = vi.spyOn(processes, 'stop').mockResolvedValue();
  const stopped = vi.spyOn(processes, 'requireStopped').mockResolvedValue();
  const launch = vi.spyOn(processes, 'launch').mockResolvedValue();
  const prepare = vi.spyOn(packages, 'prepareInstalledPackage').mockResolvedValue();
  const install = vi.spyOn(packages, 'installPackage').mockResolvedValue();
  try {
    const first = await bindOrdinary(runtime, device);
    expect(await first.operations.openApplication?.(input)).toMatchObject({
      alreadyForeground: true,
    });
    await first[Symbol.asyncDispose]();
    expect(owns).toHaveBeenCalledWith('trial', name);
    expect(stop).not.toHaveBeenCalled();
    const second = await bindOrdinary(runtime, device);
    const open = second.operations.openApplication!;
    await open({ ...input, relaunch: true });
    expect(stop.mock.contexts[0]).toBe(owns.mock.contexts[0]);
    expect(prepare).toHaveBeenCalledWith('trial', name, expect.any(AbortSignal), false);
    expect(launch).toHaveBeenCalledTimes(1);
    stopped.mockRejectedValueOnce(new Error('occupied'));
    await expect(open({ ...input, target: '/app.apk' })).rejects.toThrow('occupied');
    expect(install).not.toHaveBeenCalled();
    await open({
      ...input,
      target: '/app.apk',
      execution: { launchArgs: ['--fresh', '--window', '--profile=tablet'] },
    });
    expect(install).toHaveBeenCalledWith('trial', '/app.apk', name, expect.any(AbortSignal), true);
    expect(launch).toHaveBeenLastCalledWith(
      'trial',
      name,
      ['--window', '--profile', 'tablet'],
      expect.any(Function),
      expect.any(AbortSignal),
    );
    await expect(open({ ...input, runtimeLaunchUrl: 'example://foo' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    });
    expect(stop).toHaveBeenCalledTimes(3);
    await second[Symbol.asyncDispose]();
  } finally {
    vi.restoreAllMocks();
    await runtime.shutdown();
  }
});
