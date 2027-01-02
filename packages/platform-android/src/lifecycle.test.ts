import { afterEach, expect, test, vi } from 'vitest';
import { fakeActivityQuery } from './__tests__/test-utils/fake-adb.ts';
import type {
  CloseApplicationFinalizationInput,
  CloseApplicationInput,
  LocalApplicationInteractorHost,
  OpenApplicationInput,
} from '@agent-device/contracts/application-lifecycle-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { Interactor, SnapshotOptions } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { bindAndroidApplicationLifecycle } from './lifecycle.ts';
import { openAndroidApp, closeAndroidApp, killAndroidApp } from './app-lifecycle.ts';
import { createAndroidPortReverseManager, withAndroidAdbProvider } from './adb-executor.ts';
import { bindAndroidAdbHostStub } from './adb-host.fixtures.ts';

vi.mock('./app-lifecycle.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./app-lifecycle.ts')>()),
  killAndroidApp: vi.fn(async () => {}),
}));

vi.mock('./automation-helper.ts', () => ({
  runAndroidAutomationHelper: vi.fn(async () => undefined),
}));

const mockKillAndroidApp = vi.mocked(killAndroidApp);

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockKillAndroidApp.mockClear();
});

type LifecycleFixture = Readonly<{
  calls: string[];
  framePerfResets: string[];
  launchReports: Array<string | undefined>;
  lifecycle: ReturnType<typeof bindAndroidApplicationLifecycle>;
}>;

function createLifecycle(
  params: Readonly<{
    device?: DeviceInfo;
    snapshot?: (options: SnapshotOptions) => Promise<unknown>;
    openedAppBundleId?: string;
    launchedAppBundleId?: string;
    signal?: AbortSignal;
    restoreTestIme?: (
      device: DeviceInfo,
      input: Readonly<{ stateDir: string; shutdownTarget: boolean; signal: AbortSignal }>,
    ) => Promise<void>;
    shutdownTarget?: () => Promise<unknown>;
    open?: Interactor['open'];
    onResolve?: (signal?: AbortSignal) => void;
    setSetting?: Interactor['setSetting'];
    close?: Interactor['close'];
  }> = {},
): LifecycleFixture {
  const calls: string[] = [];
  const framePerfResets: string[] = [];
  const launchReports: Array<string | undefined> = [];
  const localInteractors: LocalApplicationInteractorHost = {
    resolve: async (_, runner) => {
      params.onResolve?.(runner.signal);
      return {
        open:
          params.open ??
          (async (app: string, options?: { terminateRunningApp?: boolean }) => {
            calls.push(`open:${app}${options?.terminateRunningApp ? ' (terminate running)' : ''}`);
            return {
              launchedAppBundleId: app.includes('://')
                ? 'com.example.follow-up'
                : params.launchedAppBundleId,
            };
          }),
        openDevice: async () => {},
        close: async (app: string) => {
          calls.push(`close:${app}`);
          await params.close?.(app);
        },
        setSetting: params.setSetting ?? (async () => {}),
        snapshot: async (options: SnapshotOptions) => {
          calls.push(`observe:${options.appBundleId}`);
          return await (params.snapshot?.(options) ?? Promise.resolve({ nodes: [] }));
        },
      } as unknown as Interactor;
    },
  };
  const host = {
    localInteractors,
    deviceReadiness: {
      android: { ensureReady: async () => ({ ...device, booted: true }) },
    },
    deviceShutdown: {
      android: {
        shutdownTarget: async () => await (params.shutdownTarget?.() ?? Promise.resolve(undefined)),
      },
    },
    androidApplications: {
      resolveOpenTarget: async () => ({}),
      inferOpenedAppBundleId: async (
        _device: DeviceInfo,
        _target: string | undefined,
        _current: string | undefined,
        launchedAppBundleId: string | undefined,
      ) => {
        launchReports.push(launchedAppBundleId);
        return 'openedAppBundleId' in params ? params.openedAppBundleId : 'com.example.app';
      },
      resetFramePerfStats: async (_device: DeviceInfo, appBundleId: string) => {
        framePerfResets.push(appBundleId);
      },
      applyRuntimeHints: async () => {},
      clearRuntimeHints: async () => {},
      activateTestIme: async () => {
        calls.push('activate-test-ime');
      },
      restoreTestIme: params.restoreTestIme ?? (async () => {}),
      recoverTestImeStartup: async () => {},
      hasTestImeRecoveryEvidence: async () => false,
    },
  } as unknown as Pick<
    PlatformRuntimeHost,
    | 'androidApplications'
    | 'clock'
    | 'commands'
    | 'deviceReadiness'
    | 'deviceShutdown'
    | 'localInteractors'
    | 'toolchains'
  >;
  const lifecycle = bindAndroidApplicationLifecycle({
    host,
    device: params.device ?? device,
    signal: params.signal ?? new AbortController().signal,
  });
  return { calls, framePerfResets, launchReports, lifecycle };
}

function openInput(overrides: Partial<OpenApplicationInput> = {}): OpenApplicationInput {
  return {
    target: 'com.example.app',
    positionals: ['com.example.app'],
    appBundleId: 'com.example.app',
    surface: 'app',
    hasExistingSession: false,
    relaunch: false,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/state',
    execution: {},
    ...overrides,
  };
}

test('relaunch refuses to open or observe after the Android exit close fence expires', async () => {
  vi.useFakeTimers();
  bindAndroidAdbHostStub({});
  const { calls, lifecycle } = createLifecycle({
    close: async (app) => await closeAndroidApp(device, app),
  });
  await withAndroidAdbProvider(
    {
      exec: async (args) => ({
        stdout:
          args[1] === 'pidof'
            ? '12345\n'
            : args[1] === 'dumpsys'
              ? 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n'
              : '',
        stderr: '',
        exitCode: 0,
      }),
    },
    { serial: device.id },
    async () => {
      const rejection = expect(
        lifecycle.openApplication(openInput({ relaunch: true })),
      ).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        details: {
          reason: 'android-app-close-timeout',
          phase: 'exit',
          packageName: 'com.example.app',
        },
      });
      await Promise.all([rejection, vi.runAllTimersAsync()]);
    },
  );
  expect(calls).toEqual(['close:com.example.app']);
});

test('relaunch opens after the stopped package restarts with a new process', async () => {
  vi.useFakeTimers();
  bindAndroidAdbHostStub({});
  const { calls, lifecycle } = createLifecycle({
    close: async (app) => await closeAndroidApp(device, app),
  });
  let pidofReads = 0;
  await withAndroidAdbProvider(
    {
      exec: async (args) => ({
        stdout:
          args[1] === 'pidof'
            ? // The first read precedes am force-stop; Android restarts the package right after it.
              pidofReads++ === 0
              ? '12345\n'
              : '67890\n'
            : args[1] === 'dumpsys'
              ? 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n'
              : '',
        stderr: '',
        exitCode: 0,
      }),
    },
    { serial: device.id },
    async () => {
      await Promise.all([
        lifecycle.openApplication(openInput({ relaunch: true })),
        vi.runAllTimersAsync(),
      ]);
    },
  );
  expect(calls.slice(0, 2)).toEqual(['close:com.example.app', 'open:com.example.app']);
});

test('preserves a runtime launch URL duration after the admitted Android follow-up open', async () => {
  const { calls, lifecycle } = createLifecycle();
  vi.spyOn(Date, 'now')
    .mockReturnValueOnce(10)
    .mockReturnValueOnce(20)
    .mockReturnValueOnce(30)
    .mockReturnValueOnce(50);

  const outcome = await lifecycle.openApplication(
    openInput({ runtimeLaunchUrl: 'example://after-open' }),
  );

  expect(calls.filter((call) => call.startsWith('open:'))).toEqual([
    'open:com.example.app',
    'open:example://after-open',
  ]);
  expect(outcome.timing.launchUrlDurationMs).toBe(20);
});

test('an Android open activates the test IME after the launch dispatch when requested', async () => {
  const { calls, lifecycle } = createLifecycle();

  await lifecycle.openApplication(openInput({ enableTestIme: true }));

  expect(calls.slice(0, 2)).toEqual(['open:com.example.app', 'activate-test-ime']);
});

test('an Android open leaves the real keyboard in place when test IME activation is disabled', async () => {
  const { calls, lifecycle } = createLifecycle();

  await lifecycle.openApplication(openInput({ enableTestIme: false }));

  expect(calls).toContain('open:com.example.app');
  expect(calls).not.toContain('activate-test-ime');
});

test('an Android app open returns only after the launched app observation settles', async () => {
  let finishCapture: () => void = () => {};
  const { calls, lifecycle } = createLifecycle({
    openedAppBundleId: 'com.example.opened',
    snapshot: async () => {
      await new Promise<void>((resolve) => {
        finishCapture = resolve;
      });
      return { nodes: [], androidSnapshot: { backend: 'android-helper', systemSurfaceOnly: true } };
    },
  });

  let settled = false;
  const opening = lifecycle.openApplication(openInput()).then((outcome) => {
    settled = true;
    return outcome;
  });
  await vi.waitFor(() => expect(calls).toContain('observe:com.example.opened'));
  await Promise.resolve();
  expect(settled).toBe(false);
  finishCapture();
  const outcome = await opening;

  expect(calls).toEqual(['open:com.example.app', 'observe:com.example.opened']);
  expect(outcome.appBundleId).toBe('com.example.opened');
  expect(outcome.timing.postOpenObservation).toBe('unobservable');
  expect(outcome.timing.postOpenObservationFailure).toBeUndefined();
  expect(outcome.timing.postOpenSettleDurationMs).toEqual(expect.any(Number));
});

test.each([true, false])(
  'the launch observation keeps its helper only when a capture follows: %s',
  async (captureFollows) => {
    const observed: SnapshotOptions[] = [];
    const { lifecycle } = createLifecycle({
      snapshot: async (options) => {
        observed.push(options);
        return { nodes: [] };
      },
    });

    await lifecycle.openApplication(openInput({ captureFollows }));

    expect(observed.map((options) => options.transient?.keepHost)).toEqual([captureFollows]);
  },
);

test('a failed launch probe reports its typed failure and the open still succeeds', async () => {
  const { lifecycle } = createLifecycle({
    snapshot: async () => {
      throw new AppError('COMMAND_FAILED', 'Android snapshot helper failed', {
        androidCaptureFailureReason: 'accessibility-timeout',
      });
    },
  });

  const outcome = await lifecycle.openApplication(openInput({ relaunch: true }));

  expect(outcome.timing.postOpenObservation).toBe('probe-failed');
  expect(outcome.timing.postOpenObservationFailure).toEqual({
    source: 'capture',
    code: 'COMMAND_FAILED',
    reason: 'accessibility-timeout',
  });
});

test('a cancelled open rejects with its cancellation', async () => {
  const controller = new AbortController();
  const canceled = createRequestCanceledError();
  const { lifecycle } = createLifecycle({
    signal: controller.signal,
    snapshot: async (options) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort(canceled);
      throw canceled;
    },
  });

  await expect(lifecycle.openApplication(openInput())).rejects.toBe(canceled);
});

test('a URL open has no launched app to observe and leaves the observation unset', async () => {
  const { calls, lifecycle } = createLifecycle({ openedAppBundleId: 'com.example.browser' });

  const outcome = await lifecycle.openApplication(
    openInput({
      target: 'https://example.com',
      positionals: ['https://example.com'],
      appBundleId: undefined,
    }),
  );

  expect(calls).toEqual(['open:https://example.com']);
  expect(outcome.timing.postOpenObservation).toBeUndefined();
});

test('an app open whose launched package cannot be identified reports it unidentified', async () => {
  const { calls, lifecycle } = createLifecycle({ openedAppBundleId: undefined });

  const outcome = await lifecycle.openApplication(
    openInput({ target: 'Example', positionals: ['Example'], appBundleId: undefined }),
  );

  expect(calls).toEqual(['open:Example']);
  expect(outcome.timing.postOpenObservation).toBe('app-unidentified');
});

function finalizationInput(
  overrides: Partial<CloseApplicationFinalizationInput> = {},
): CloseApplicationFinalizationInput {
  return {
    appBundleId: 'com.example.app',
    surface: 'app',
    retainRunner: false,
    stateDir: '/state',
    ...overrides,
  };
}

function closeInput(overrides: Partial<CloseApplicationInput> = {}): CloseApplicationInput {
  return {
    positionals: ['com.example.app'],
    appBundleId: 'com.example.app',
    surface: 'app',
    execution: {},
    ...overrides,
  };
}

test('an Android relaunch closes the requested package before opening it', async () => {
  const { calls, lifecycle } = createLifecycle({ openedAppBundleId: 'com.android.settings' });

  await lifecycle.openApplication(
    openInput({
      target: 'com.android.settings',
      positionals: ['com.android.settings'],
      appBundleId: 'com.android.settings',
      relaunch: true,
    }),
  );

  expect(calls.slice(0, 2)).toEqual(['close:com.android.settings', 'open:com.android.settings']);
});

test('a missing serial during relaunch stops before open and stays verifiable on close', async () => {
  bindAndroidAdbHostStub({});
  const { calls, lifecycle } = createLifecycle({
    close: async (app) => await closeAndroidApp(device, app),
  });
  await withAndroidAdbProvider(
    {
      exec: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: `adb: device '${device.id}' not found`,
      }),
    },
    { serial: device.id },
    async () => {
      await expect(lifecycle.closeApplication(closeInput())).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        details: { reason: 'android-process-probe-unavailable' },
      });
      await expect(lifecycle.openApplication(openInput({ relaunch: true }))).rejects.toMatchObject({
        code: 'DEVICE_NOT_FOUND',
        details: { serial: device.id, adbFailure: 'device_not_found', adbHostRefusal: true },
      });
    },
  );
  expect(calls).toEqual(['close:com.example.app', 'close:com.example.app']);
});

test.each([
  [{ exitCode: 1 }, { exitCode: 1, reason: 'android-app-launch-failed', phase: 'relaunch-close' }],
  [{ reason: 'android-app-close-timeout' }, { reason: 'android-app-close-timeout' }],
])('a failed relaunch stop with %o leaves with a reason', async (details, expected) => {
  const failure = new AppError('COMMAND_FAILED', 'am force-stop failed', details);
  const { calls, lifecycle } = createLifecycle({
    close: async () => {
      throw failure;
    },
  });
  await expect(lifecycle.openApplication(openInput({ relaunch: true }))).rejects.toBe(failure);
  expect(failure.details).toEqual(expected);
  expect(calls).toEqual(['close:com.example.app']);
});

test('a bad second argument after the relaunch close carries no dispatch verdict', async () => {
  const { calls, lifecycle } = createLifecycle({ openedAppBundleId: 'com.example.app' });

  const failure = await lifecycle
    .openApplication(
      openInput({
        target: 'com.example.app',
        positionals: ['com.example.app', 'bad'],
        appBundleId: 'com.example.app',
        relaunch: true,
      }),
    )
    .catch((error: unknown) => error);

  expect(failure).toMatchObject({ code: 'INVALID_ARGS' });
  expect(calls).toEqual(['close:com.example.app']);
  expect((failure as { details?: { dispatched?: unknown } }).details?.dispatched).toBeUndefined();
});

test('an Android intent relaunch has the launch terminate its handler and records the resumed owner', async () => {
  const { calls, framePerfResets, lifecycle } = createLifecycle({
    openedAppBundleId: 'com.android.settings',
  });

  const outcome = await lifecycle.openApplication(
    openInput({
      target: 'settings',
      positionals: ['settings'],
      appBundleId: undefined,
      relaunch: true,
    }),
  );

  expect(calls).toEqual(['open:settings (terminate running)', 'observe:com.android.settings']);
  expect(framePerfResets).toEqual(['com.android.settings']);
  expect(outcome.appBundleId).toBe('com.android.settings');
});

test('the owner inference receives the package the primary launch reported', async () => {
  const { launchReports, lifecycle } = createLifecycle({
    launchedAppBundleId: 'com.android.settings',
  });

  await lifecycle.openApplication(
    openInput({
      target: 'settings',
      positionals: ['settings'],
      appBundleId: undefined,
      runtimeLaunchUrl: 'example://after-open',
    }),
  );

  expect(launchReports).toEqual(['com.android.settings']);
});

test.each<[string, string | undefined, string[], boolean]>([
  ['the opened app', 'com.example.app', [], true],
  ['the system resolver', 'android', [], false],
  ['another app', 'com.example.other', [], false],
  ['no app', undefined, [], false],
  ['the opened app for a chosen user', 'com.example.app', ['--user', '10'], false],
])('a launch that started %s is launch evidence only for the opened app', async (...row) => {
  const [, launchedAppBundleId, launchArgs, evidence] = row;
  const fixture = createLifecycle({ launchedAppBundleId });
  const outcome = await fixture.lifecycle.openApplication(
    openInput({
      target: 'com.example.app',
      positionals: ['com.example.app'],
      appBundleId: 'com.example.app',
      execution: { ...openInput().execution, launchArgs },
    }),
  );
  expect(outcome.launchedAtMs !== undefined).toBe(evidence);
});

test('a launch that ended in a crash dialog dispatches nothing more to the crashed app', async () => {
  const { calls, framePerfResets, lifecycle } = createLifecycle({
    open: async (app) => {
      calls.push(`open:${app}`);
      return {
        launchedAppBundleId: 'com.example.app',
        endedBy: 'crash-dialog',
        otherLauncherActivities: ['com.example.app/.Second'],
      };
    },
  });
  const outcome = await lifecycle.openApplication(
    openInput({ runtimeLaunchUrl: 'example://after-open', enableTestIme: true }),
  );
  expect(calls).toEqual(['open:com.example.app', 'activate-test-ime']);
  expect(framePerfResets).toEqual([]);
  expect(outcome).toMatchObject({
    appBundleId: 'com.example.app',
    endedBy: 'crash-dialog',
    otherLauncherActivities: ['com.example.app/.Second'],
    timing: { postOpenObservation: 'unobservable' },
  });
});

test('an Android intent relaunch that resumes no app closes nothing and stays unidentified', async () => {
  const { calls, lifecycle } = createLifecycle({ openedAppBundleId: undefined });

  const outcome = await lifecycle.openApplication(
    openInput({
      target: 'settings',
      positionals: ['settings'],
      appBundleId: undefined,
      relaunch: true,
    }),
  );

  expect(calls).toEqual(['open:settings (terminate running)']);
  expect(outcome.appBundleId).toBeUndefined();
  expect(outcome.timing.postOpenObservation).toBe('app-unidentified');
});

test('close --shutdown restores the keyboard and only then kills the emulator (#3318)', async () => {
  const sequence: string[] = [];
  let finishRestore: () => void = () => {};
  const { lifecycle } = createLifecycle({
    restoreTestIme: async (_device, input) => {
      sequence.push(`restore:${input.shutdownTarget}`);
      await new Promise<void>((resolve) => {
        finishRestore = resolve;
      });
      sequence.push('restored');
    },
    shutdownTarget: async () => {
      sequence.push('shutdown');
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    },
  });

  let settled = false;
  const finalizing = lifecycle
    .finalizeApplicationClose(finalizationInput({ shutdownTarget: true }))
    .then((result) => {
      settled = true;
      return result ?? {};
    });
  await vi.waitFor(() => expect(sequence).toEqual(['restore:true']));
  await Promise.resolve();
  // The kill must wait on the awaited restore, which absorbs the settings-provider flush window.
  expect(settled).toBe(false);
  expect(sequence).toEqual(['restore:true']);
  finishRestore();

  const result = await finalizing;
  expect(sequence).toEqual(['restore:true', 'restored', 'shutdown']);
  expect(result.shutdown).toMatchObject({ success: true });
});

test('close --shutdown is ignored for a physical Android device', async () => {
  const shutdownTarget = vi.fn(async () => ({
    success: true,
    exitCode: 0,
    stdout: '',
    stderr: '',
  }));
  const { lifecycle } = createLifecycle({
    device: { ...device, id: 'R5CT123456A', kind: 'device' },
    shutdownTarget,
  });

  const result = await lifecycle.finalizeApplicationClose(
    finalizationInput({ shutdownTarget: true }),
  );

  expect(shutdownTarget).not.toHaveBeenCalled();
  expect(result).toEqual({});
});

test('an ordinary close tells the restore no emulator kill is coming', async () => {
  const sequence: string[] = [];
  const { lifecycle } = createLifecycle({
    restoreTestIme: async (_device, input) => {
      sequence.push(`restore:${input.shutdownTarget}`);
    },
    shutdownTarget: async () => {
      sequence.push('shutdown');
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    },
  });

  const result = await lifecycle.finalizeApplicationClose(finalizationInput());

  expect(sequence).toEqual(['restore:false']);
  expect(result).toEqual({});
});

test('kill mode kills the target without resolving an interactor', async () => {
  const { calls, lifecycle } = createLifecycle();

  await lifecycle.closeApplication(closeInput({ mode: 'kill' }));

  expect(calls).toEqual([]);
  expect(mockKillAndroidApp).toHaveBeenCalledExactlyOnceWith(device, 'com.example.app');
});

test('a close without a mode force-stops through the interactor', async () => {
  const { calls, lifecycle } = createLifecycle();

  await lifecycle.closeApplication(closeInput());

  expect(calls).toEqual(['close:com.example.app']);
  expect(mockKillAndroidApp).not.toHaveBeenCalled();
});

test('kill mode without any target fails instead of reading as success', async () => {
  const { lifecycle } = createLifecycle();

  await expect(
    lifecycle.closeApplication(closeInput({ mode: 'kill', positionals: [] })),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(mockKillAndroidApp).not.toHaveBeenCalled();
});

const metroHints = () => ({
  values: { metroHost: 'localhost', metroPort: '8085' },
  apply: vi.fn(async () => {}),
});
test.each(['direct', 'app-bound', 'follow-up', 'unrelated', 'ipv6'])(
  'the %s localhost URL respects the selected Metro route',
  async (kind) => {
    bindAndroidAdbHostStub();
    const url =
      kind === 'unrelated'
        ? 'http://localhost:9090/path'
        : kind === 'ipv6'
          ? 'http://[::1]:9090/path'
          : 'http://localhost:8085/path';
    const app = 'com.example.app';
    const { lifecycle } = createLifecycle({
      open: async (target, options) => {
        await openAndroidApp(device, target, options);
      },
    });
    const commands: string[] = [];
    await withAndroidAdbProvider(
      {
        exec: async (args) => {
          commands.push(args.join(' '));
          return {
            exitCode: 0,
            stdout: args[1] === 'pm' ? 'package:com.example.app' : (fakeActivityQuery(args) ?? ''),
            stderr: '',
          };
        },
      },
      { serial: device.id },
      () =>
        lifecycle.openApplication(
          openInput({
            execution: { metroRoutePort: 8085 },
            target: kind === 'direct' ? url : app,
            positionals: kind === 'direct' ? [url] : kind === 'app-bound' ? [app, url] : [app],
            runtimeLaunchUrl: kind === 'direct' || kind === 'app-bound' ? undefined : url,
            runtimeHints: metroHints(),
          }),
        ),
    );
    expect(commands.some((command) => command.includes(url))).toBe(true);
    expect(commands.filter((command) => command.startsWith('reverse'))).toEqual(
      kind === 'unrelated' || kind === 'ipv6' ? ['reverse tcp:9090 tcp:9090'] : [],
    );
  },
);

test.each([true, false])(
  'Expo launch clears existing state once before delivery and skips preferences (explicit %s)',
  async (explicit) => {
    bindAndroidAdbHostStub();
    const url = 'demo://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8085';
    const effects: string[] = [];
    let loggedIn = true;
    const { lifecycle } = createLifecycle({
      setSetting: async (key, value, app) => {
        effects.push([key, value, app].join(' '));
        loggedIn = false;
      },
      open: async (app, options) => {
        expect(loggedIn).toBe(false);
        effects.push(options?.url ?? app);
      },
    });
    const runtimeHints = metroHints();
    await withAndroidAdbProvider(
      { exec: async () => ({ exitCode: 0, stdout: 'Scheme: "exp+demo"', stderr: '' }) },
      { serial: device.id },
      () =>
        lifecycle.openApplication(
          openInput({
            runtimeHints,
            execution: { clearAppState: true },
            runtimeLaunchUrl: explicit ? url : undefined,
          }),
        ),
    );
    expect(runtimeHints.apply).not.toHaveBeenCalled();
    expect(effects).toEqual([
      'clear-app-state clear com.example.app',
      ...(explicit
        ? ['com.example.app', url]
        : [expect.stringContaining('exp+demo://expo-development-client/')]),
    ]);
  },
);

test('explicit localhost URL creates a reverse and the same lease can borrow it for Metro', async () => {
  bindAndroidAdbHostStub();
  const url = 'http://localhost:8085/path';
  const commands: string[] = [];
  const exec = async (args: readonly string[]) => {
    commands.push(args.join(' '));
    return {
      exitCode: 0,
      stdout: args[1] === '--list' ? 'host tcp:8085 tcp:8085' : '',
      stderr: '',
    };
  };
  const reverse = createAndroidPortReverseManager(exec);
  const { lifecycle } = createLifecycle({
    open: async (target, options) => {
      await openAndroidApp(device, target, options);
    },
  });
  await withAndroidAdbProvider({ exec, reverse }, { serial: device.id }, async () => {
    await lifecycle.openApplication(
      openInput({ target: url, positionals: [url], runtimeHints: metroHints() }),
    );
    const prepared = await lifecycle.prepareApplicationOpen({
      hasExistingSession: true,
      surface: 'app',
      prewarmRunnerOnColdBoot: false,
      execution: {},
    });
    if (!prepared) throw new Error('Missing Android Metro capability');
    const release = await prepared.startMetroForward(8085);
    await release();
  });
  expect(commands.filter((command) => command.startsWith('reverse'))).toEqual([
    'reverse tcp:8085 tcp:8085',
    'reverse --list',
  ]);
  expect(await reverse.list?.()).toMatchObject([{ ownerId: 'localhost-url' }]);
});

test('a result deadline alone stops the relaunch before it can open', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const { calls, lifecycle } = createLifecycle({
    onResolve: (bound) => {
      signal = bound;
    },
    close: async () => {
      await vi.advanceTimersByTimeAsync(80);
      if (signal?.aborted) throw createRequestCanceledError();
    },
  });
  await expect(
    lifecycle.openApplication(
      openInput({
        relaunch: true,
        execution: { requestDeadlineAtMs: Date.now() + 75 },
      }),
    ),
  ).rejects.toMatchObject({ details: { reason: 'daemon_request_timeout' } });
  expect(signal?.aborted).toBe(true);
  expect(calls).toEqual(['close:com.example.app']);
});

test('an expired result deadline admits neither the stop nor the launch', async () => {
  const { calls, lifecycle } = createLifecycle();
  await expect(
    lifecycle.openApplication(
      openInput({
        relaunch: true,
        execution: { requestDeadlineAtMs: Date.now() },
      }),
    ),
  ).rejects.toMatchObject({ details: { reason: 'daemon_request_timeout' } });
  expect(calls).toEqual([]);
});

test('a completed launch keeps its original signal for post-open observation', async () => {
  vi.useFakeTimers();
  const { signal } = new AbortController();
  const { lifecycle } = createLifecycle({
    signal,
    snapshot: async (options) => {
      await vi.advanceTimersByTimeAsync(90);
      expect(options.signal).toBe(signal);
      return { nodes: [] };
    },
  });
  const result = await lifecycle.openApplication(
    openInput({ execution: { requestDeadlineAtMs: Date.now() + 75 } }),
  );
  expect(result.timing.postOpenObservation).toBe('observable');
});
