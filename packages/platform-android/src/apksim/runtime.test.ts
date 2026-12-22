import path from 'node:path';
import { promises as fs } from 'node:fs';
import { inspect } from 'node:util';
import { withCommandHost } from '@agent-device/host-kit/command';
import {
  flushDiagnosticsToSessionFile,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { buildStoredZipArchive } from '../manifest.fixtures.ts';
import { expect, test, vi } from 'vitest';
import { androidRuntimeHost, bindOrdinary } from '../runtime.fixtures.ts';
import { createAndroidPlatformRuntime } from '../runtime.ts';

vi.mock(import('./control.ts'), async (original) => ({
  ...(await original()),
  instanceRoot: (name: string) => '/test/apksim/' + name,
}));

test('a canceled request reports its cancellation before it looks for the Android CLI', async () => {
  const runtime = createAndroidPlatformRuntime(androidRuntimeHost());
  const canceled = new AbortController();
  canceled.abort(new Error('canceled'));
  const binding = await runtime.bind({
    device: { platform: 'android', kind: 'simulator', id: 'apksim:lab', name: 'lab' },
    intent: { kind: 'ordinary' },
    scope: {
      signal: canceled.signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  try {
    await withCommandHost(
      { host: createTestHostEnvironment({ env: { PATH: '' } }), requestEnv: undefined },
      async () => {
        await expect(binding.operations.listApps!({} as never)).rejects.toBe(
          canceled.signal.reason,
        );
      },
    );
  } finally {
    await binding[Symbol.asyncDispose]();
    await runtime.shutdown();
  }
});

test('apksim binds only native capabilities without probing adb or the recorder', async () => {
  const runtime = createAndroidPlatformRuntime(
    androidRuntimeHost({
      androidTools: {
        probeClipboardShellSupport: async () => {
          throw new Error('adb');
        },
      },
      screenRecording: undefined,
      // The daemon resolves a local transport for an apksim serial. App logs stream through the socket.
      processTransports: {
        resolve: async () => ({
          mode: 'local',
          start: async () => await Promise.reject(new Error('host transport used')),
        }),
      },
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
  expect(facts.operations.setSetting).toEqual({
    available: true,
    subjects: { appearance: { available: true } },
    unlisted: expect.objectContaining({
      available: false,
      hint: 'apksim supports only settings appearance light|dark|toggle.',
    }),
  });
  expect(facts.operations.readSetting).toMatchObject({
    available: false,
    hint: 'This operation is unavailable on apksim.',
  });
  await expect(
    binding.operations.resolveOpenTarget?.({ target: 'dev.example', surface: 'app' }),
  ).resolves.toEqual({ appBundleId: 'dev.example' });
  await binding[Symbol.asyncDispose]();
  await runtime.shutdown();
});

test('request disposal preserves the owned instance and relaunch checks for a foreign socket', async () => {
  const { ApksimProcesses } = await import('./lifecycle.ts');
  const packages = await import('./packages.ts');
  const androidCli = await import('./android-cli.ts');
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
  const openRunning = vi
    .spyOn(processes, 'openRunning')
    .mockImplementation(async (_instance, _name, _attach, deliver) => {
      await deliver();
      return 'launched';
    });
  const stop = vi.spyOn(processes, 'stop').mockResolvedValue();
  const stopped = vi.spyOn(processes, 'requireStopped').mockResolvedValue();
  const launch = vi.spyOn(processes, 'launch').mockResolvedValue();
  const prepare = vi.spyOn(packages, 'prepareInstalledPackage').mockResolvedValue();
  const install = vi.spyOn(packages, 'installPackage').mockResolvedValue();
  const cli = '/cli/android';
  const resolve = vi.spyOn(androidCli, 'resolveAndroidCli').mockResolvedValue(cli);
  try {
    await withCommandHost(
      { host: createTestHostEnvironment(), requestEnv: undefined },
      async () => {
        const first = await bindOrdinary(runtime, device);
        expect(await first.operations.openApplication?.(input)).toMatchObject({
          alreadyForeground: true,
        });
        await first[Symbol.asyncDispose]();
        expect(openRunning).toHaveBeenCalledWith(
          'trial',
          name,
          true,
          expect.any(Function),
          expect.any(AbortSignal),
        );
        expect(stop).not.toHaveBeenCalled();
        const second = await bindOrdinary(runtime, device);
        const open = second.operations.openApplication!;
        await open({ ...input, relaunch: true });
        expect(stop.mock.contexts[0]).toBe(openRunning.mock.contexts[0]);
        expect(prepare).toHaveBeenCalledWith(cli, 'trial', name, expect.any(AbortSignal), false);
        expect(launch).toHaveBeenCalledTimes(1);
        expect(resolve).toHaveBeenCalledTimes(1);
        const dir = await mkdtempForTest('ad-stage-');
        const target = path.join(dir, 'app.apk');
        const original = buildStoredZipArchive(
          new Map([['AndroidManifest.xml', Buffer.from('<manifest package="dev.example"/>')]]),
        );
        await fs.writeFile(target, original);
        expect(await second.operations.resolveOpenTarget?.({ target, surface: 'app' })).toEqual({
          appBundleId: name,
        });
        await fs.writeFile(target, 'changed after inspection');
        await expect(open({ ...input, target: target + '.apk' })).rejects.toMatchObject({
          code: 'INVALID_ARGS',
        });
        stopped.mockRejectedValueOnce(new Error('occupied'));
        await expect(open({ ...input, target })).rejects.toThrow('occupied');
        expect(install).not.toHaveBeenCalled();
        await open({
          ...input,
          target,
          execution: { launchArgs: ['--fresh', '--window', '--profile=tablet'] },
        });
        const staged = install.mock.calls[0]![2];
        expect(install).toHaveBeenCalledWith(
          cli,
          'trial',
          staged,
          name,
          expect.any(AbortSignal),
          true,
        );
        expect(await fs.readFile(staged)).toEqual(original);
        expect(launch).toHaveBeenLastCalledWith(
          cli,
          'trial',
          name,
          ['--window', '--profile', 'tablet'],
          expect.any(Function),
          expect.any(AbortSignal),
          undefined,
        );
        // One lookup per open that reached the stop: install and launch shared it.
        expect(resolve).toHaveBeenCalledTimes(3);
        await expect(
          open({ ...input, execution: { launchArgs: ['--es', 'route', 'ho\u0000me'] } }),
        ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
        expect(stop).toHaveBeenCalledTimes(3);
        await second[Symbol.asyncDispose]();
        await expect(fs.stat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
      },
    );
  } finally {
    vi.restoreAllMocks();
    await runtime.shutdown();
  }
});

test.each([
  {
    refusal: 'a missing file',
    value: 'q7Lm2xVb',
    code: 'TOOL_MISSING',
    message: 'Install the Android CLI with apksim support.',
    spawned: false,
  },
  {
    refusal: 'a file it may not execute',
    mode: 0o644,
    value: 'q7Lm2xVb',
    code: 'TOOL_MISSING',
    message: 'Install the Android CLI with apksim support.',
    spawned: false,
  },
  {
    refusal: 'a value over the argument limit',
    mode: 0o755,
    value: 'q7Lm2xVb'.repeat(2 ** 18),
    code: 'COMMAND_FAILED',
    message: 'apksim did not start.',
    errno: 'E2BIG',
    hint: 'The launch arguments are too long (E2BIG). Shorten them and retry.',
  },
  {
    refusal: 'an activity with a null byte',
    mode: 0o755,
    value: 'q7Lm2xVb',
    activity: 'q7Lm\u00002xVb',
    code: 'COMMAND_FAILED',
    message: 'apksim did not start.',
  },
])(
  'a launch the host refuses for $refusal keeps the intent extras out of the error and the diagnostics',
  async ({ mode, value, activity, code, message, errno, hint, spawned = true }) => {
    const { ApksimProcesses } = await import('./lifecycle.ts');
    const packages = await import('./packages.ts');
    const bin = await mkdtempForTest('ad-apksim-bin-');
    if (mode) await fs.writeFile(path.join(bin, 'android'), '#!/bin/sh\n', { mode });
    const logPath = path.join(await mkdtempForTest('ad-apksim-log-'), 'request.ndjson');
    const name = 'dev.example';
    const runtime = createAndroidPlatformRuntime(androidRuntimeHost());
    vi.spyOn(ApksimProcesses.prototype, 'requireStopped').mockResolvedValue();
    vi.spyOn(packages, 'prepareInstalledPackage').mockResolvedValue();
    try {
      const failure: unknown = await withDiagnosticsScope({ logPath, debug: true }, () =>
        withCommandHost(
          { host: createTestHostEnvironment({ env: { PATH: bin } }), requestEnv: undefined },
          async () => {
            const binding = await bindOrdinary(runtime, {
              platform: 'android',
              kind: 'simulator',
              id: 'apksim:refused',
              name: 'refused',
            });
            try {
              return await binding.operations.openApplication!({
                target: name,
                positionals: [name],
                appBundleId: name,
                surface: 'app',
                hasExistingSession: false,
                relaunch: false,
                prewarmRunnerBeforeOpen: false,
                enableTestIme: false,
                stateDir: '/state',
                execution: {
                  activity,
                  launchArgs: [
                    '--es',
                    'landing-route',
                    value,
                    '--ez',
                    'first-visit',
                    'true',
                    '--ei',
                    'retry-count',
                    '2147480011',
                  ],
                },
              }).then(
                () => undefined,
                (error: unknown) => error,
              );
            } finally {
              await binding[Symbol.asyncDispose]();
              flushDiagnosticsToSessionFile({ force: true });
            }
          },
        ),
      );
      expect(failure).toMatchObject({ code, message });
      expect(failure).toHaveProperty(
        'details',
        spawned
          ? { cmd: 'android', ...(errno ? { errno } : {}), ...(hint ? { hint } : {}) }
          : undefined,
      );
      expect(failure).toHaveProperty('cause', undefined);
      const reported = [
        inspect(failure, { depth: null, showHidden: true }),
        // A lookup that finds no CLI spawns nothing, so it writes no diagnostics.
        spawned ? await fs.readFile(logPath, 'utf8') : '',
      ].join('\n');
      if (spawned) expect(reported).toContain('exec_command');
      for (const word of [
        'landing-route',
        'q7Lm',
        '2xVb',
        'first-visit',
        'retry-count',
        '2147480011',
      ])
        expect(reported).not.toContain(word);
    } finally {
      vi.restoreAllMocks();
      await runtime.shutdown();
    }
  },
);

test('a link reaches the running app, and a restart or a stopped app takes it as its launch', async () => {
  const { ApksimProcesses } = await import('./lifecycle.ts');
  const links = await import('./links.ts');
  const packages = await import('./packages.ts');
  const androidCli = await import('./android-cli.ts');
  const processes = ApksimProcesses.prototype;
  const name = 'dev.example';
  // A link that ends like an APK file name is still a link.
  const url = 'https://example.com/download.apk';
  const input = {
    target: name,
    positionals: [name, url],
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
  const openRunning = vi
    .spyOn(processes, 'openRunning')
    .mockImplementation(async (_instance, _name, _attach, deliver) => {
      await deliver();
      return 'launched';
    });
  const stop = vi.spyOn(processes, 'stop').mockResolvedValue();
  vi.spyOn(processes, 'requireStopped').mockResolvedValue();
  vi.spyOn(packages, 'prepareInstalledPackage').mockResolvedValue();
  const launch = vi.spyOn(processes, 'launch').mockResolvedValue();
  const start = vi.spyOn(links, 'startLink').mockResolvedValue();
  vi.spyOn(androidCli, 'resolveAndroidCli').mockResolvedValue('/cli/android');
  try {
    const { operations } = await bindOrdinary(runtime, {
      platform: 'android',
      kind: 'simulator',
      id: 'apksim:trial',
      name: 'trial',
    });
    const open = async (request: Parameters<NonNullable<typeof operations.openApplication>>[0]) =>
      await withCommandHost({ host: createTestHostEnvironment(), requestEnv: undefined }, () =>
        operations.openApplication!(request),
      );
    expect(
      await operations.resolveOpenTarget?.({
        target: url,
        currentAppBundleId: name,
        surface: 'app',
      }),
    ).toEqual({ appBundleId: name });

    const linkOnly = { ...input, target: url, positionals: [url] };
    const launchUrl = { ...input, positionals: [name], runtimeLaunchUrl: url };
    for (const request of [input, linkOnly, launchUrl]) {
      start.mockClear();
      expect(await open(request)).toEqual({ appBundleId: name, timing: {} });
      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        name,
        url,
        expect.any(AbortSignal),
      );
    }
    expect(stop).not.toHaveBeenCalled();

    start.mockClear();
    const cold = async (request: Parameters<typeof open>[0]) => {
      await open(request);
      expect(launch.mock.lastCall?.[6]).toBe(url);
    };
    await cold({ ...input, relaunch: true });
    await cold({ ...input, execution: { launchArgs: ['--window'] } });
    openRunning.mockResolvedValue(undefined);
    await cold(input);
    await cold(linkOnly);
    expect(launch).toHaveBeenCalledTimes(4);
    expect(start).not.toHaveBeenCalled();

    for (const refused of [
      { ...linkOnly, appBundleId: undefined },
      { ...linkOnly, execution: { clearAppState: true } },
    ])
      await expect(open(refused)).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(launch).toHaveBeenCalledTimes(4);
  } finally {
    vi.restoreAllMocks();
    await runtime.shutdown();
  }
});

test('commands and logs doctor name the crash that ended the app', async () => {
  const { ApksimProcesses } = await import('./lifecycle.ts');
  const report = '/test/apksim/lab/last_crash.txt';
  const crash = vi
    .spyOn(ApksimProcesses.prototype, 'crashReport')
    .mockResolvedValue({ path: report, packageName: 'dev.example' });
  const runtime = createAndroidPlatformRuntime(androidRuntimeHost());
  try {
    const { operations } = await bindOrdinary(runtime, {
      platform: 'android',
      kind: 'simulator',
      id: 'apksim:lab',
      name: 'lab',
    });
    const crashed = { reason: 'android_apksim_app_crashed', crashReportPath: report };
    await expect(operations.appState?.({ appBundleId: 'dev.example' })).rejects.toMatchObject({
      details: crashed,
    });
    await expect(operations.longPressPoint?.({ point: { x: 1, y: 1 } })).rejects.toMatchObject({
      details: crashed,
    });
    expect(
      (await operations.appLogDoctor?.({ appBundleId: 'dev.example' }))?.notes.join(' '),
    ).toContain(`${report}. Then run open dev.example`);
    expect(crash).toHaveBeenCalledWith('lab', undefined, expect.any(AbortSignal));
    expect(crash).toHaveBeenCalledWith('lab', 'dev.example', expect.any(AbortSignal));
  } finally {
    vi.restoreAllMocks();
    await runtime.shutdown();
  }
});
