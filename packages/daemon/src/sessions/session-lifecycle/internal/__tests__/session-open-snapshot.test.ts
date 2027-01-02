import { TVOS_SIMULATOR } from '@agent-device/test-kit';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import { beforeEach, expect, test, vi } from 'vitest';
import { snapshotRuntimeFixture } from '../../../../__tests__/support/snapshot-runtime-fixture.ts';
import { repairPublication } from '../../../../__tests__/support/session-factories.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

const dispatchSnapshotViaRuntime = vi.hoisted(() => vi.fn());
const getRequestDeadlineMs = vi.hoisted(() => vi.fn());

vi.mock('@agent-device/host-kit/request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/request')>()),
  getRequestDeadlineMs,
}));

vi.mock('../../../snapshot-runtime.ts', () => ({ dispatchSnapshotViaRuntime }));

import {
  makeSessionStore,
  makeSession,
  makeAndroidEmulator,
  makeAppleSimulator,
} from './session-open-runtime.fixtures.ts';
import { AppError } from '@agent-device/kernel/errors';
import type { DaemonRequest } from '../../../../core/daemon-request.ts';
import {
  composeOpenWithInitialSnapshot,
  openComposesInitialSnapshot,
} from '../session-open-snapshot.ts';

const inspectFacts = vi.fn();
const bindDevice = vi.fn();
const LAUNCHED_AT_MS = 1_750_000_000_000;
let sessionStore: ReturnType<typeof makeSessionStore>;
let ref: ReturnType<typeof sessionStore.publish>;

function baseRequest(overrides: Partial<DaemonRequest> = {}): DaemonRequest {
  return {
    token: 't',
    session: 'default',
    command: 'open',
    positionals: [],
    flags: {},
    ...overrides,
  };
}

beforeEach(() => {
  sessionStore = makeSessionStore();
  ref = sessionStore.publish('default', makeSession('default', makeAndroidEmulator()));
  dispatchSnapshotViaRuntime.mockReset();
  inspectFacts.mockReset();
  bindDevice.mockReset();
  getRequestDeadlineMs.mockReset();
});

// --- openComposesInitialSnapshot ---

test.each([
  ['an app', { positionals: ['Settings'] }, true],
  ['a URL', { positionals: ['https://example.com'] }, true],
  ['an app and a URL', { positionals: ['Expo Go', 'exp://127.0.0.1:8081'] }, true],
  ['a macOS surface', { flags: { surface: 'desktop' as const } }, true],
  ['a relaunch of the session app', { flags: { relaunch: true } }, true],
  ['no target', {}, false],
  ['an app with --no-snapshot', { positionals: ['Settings'], flags: { snapshot: false } }, false],
])('an open with %s composes the initial snapshot: %s', (_label, overrides, expected) => {
  expect(openComposesInitialSnapshot(baseRequest(overrides))).toBe(expected);
});

// --- composeOpenWithInitialSnapshot ---

const okOpenResponse: DaemonResponse = { ok: true, data: { session: 'default' } };
const failedOpenResponse: DaemonResponse = {
  ok: false,
  error: { code: 'AMBIGUOUS_MATCH', message: 'nope' },
};

test('passes a failed open response through untouched', async () => {
  const result = await composeOpenWithInitialSnapshot({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: baseRequest({ positionals: ['Demo'] }),
    ref,
    logPath: '/tmp/daemon.log',
    sessionStore,
    launchedAtMs: LAUNCHED_AT_MS,
    openResponse: failedOpenResponse,
    inspectFacts,
    bindDevice,
  });

  expect(result).toBe(failedOpenResponse);
  expect(dispatchSnapshotViaRuntime).not.toHaveBeenCalled();
});

test('skips target activation after an unreadable tvOS launch probe', async () => {
  const openResponse = { ok: true as const, data: { launchConfirmationProbeFailure: 'runner' } };
  const result = await composeOpenWithInitialSnapshot({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: baseRequest({ positionals: ['Demo'] }),
    ref: sessionStore.publish('tv', makeSession('tv', TVOS_SIMULATOR)),
    logPath: '/tmp/daemon.log',
    sessionStore,
    launchedAtMs: LAUNCHED_AT_MS,
    openResponse,
    inspectFacts,
    bindDevice,
  });

  expect(result).toBe(openResponse);
  expect(dispatchSnapshotViaRuntime).not.toHaveBeenCalled();
});

test('attaches the initial INTERACTIVE snapshot by delegating to the existing snapshot runtime dispatch', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: { nodes: [], truncated: false } });

  const req = baseRequest({ positionals: ['xyz.blueskyweb.app'] });
  const result = await composeOpenWithInitialSnapshot({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req,
    ref,
    logPath: '/tmp/daemon.log',
    sessionStore,
    launchedAtMs: LAUNCHED_AT_MS,
    openResponse: okOpenResponse,
    inspectFacts,
    bindDevice,
  });

  // #1670 P1: the composed dispatch must BE the `snapshot -i` path — the CLI
  // maps `-i` to snapshotInteractiveOnly, the key the snapshot runtime reads.
  expect(dispatchSnapshotViaRuntime).toHaveBeenCalledWith({
    createCommandSurface: fakeCreateCommandSurface,
    req: {
      ...req,
      command: 'snapshot',
      positionals: [],
      flags: { ...req.flags, snapshotInteractiveOnly: true, noRecord: true },
    },
    sessionName: 'default',
    sessionRef: ref,
    logPath: '/tmp/daemon.log',
    sessionStore,
    inspectFacts,
    bindDevice,
    platformServices: daemonPlatformServicesFixture(),
  });
  expect(result).toEqual({
    ok: true,
    data: { session: 'default', snapshot: { nodes: [], truncated: false } },
  });
});

function openedApp(
  target = 'com.example.app',
  confirmation?: Record<string, unknown>,
  address = 'demo',
  device: Parameters<typeof makeSession>[1] = makeAppleSimulator(),
  launchedAtMs: number | null = LAUNCHED_AT_MS,
  endedBy?: 'crash-dialog',
) {
  sessionStore = makeSessionStore();
  const appBundleId = 'com.example.app';
  const opened = sessionStore.publish(address, {
    ...makeSession(address, device),
    appBundleId,
  });
  return composeOpenWithInitialSnapshot({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: baseRequest({
      session: address,
      positionals: confirmation ? [target, 'demo://cart'] : [target],
    }),
    ref: opened,
    logPath: '/tmp/daemon.log',
    sessionStore,
    launchedAtMs: launchedAtMs ?? undefined,
    launchedPid: 4242,
    endedBy,
    openResponse: {
      ok: true,
      data: {
        session: address,
        appBundleId,
        ...confirmation,
        warnings: [confirmation ? 'Check with alert get' : 'earlier'],
      },
    },
    inspectFacts,
    bindDevice,
  });
}

const captureError = {
  code: 'COMMAND_FAILED',
  message: 'capture failed',
  hint: 'Retry snapshot -i',
  diagnosticId: 'diag-1',
  details: { reason: 'runner_unavailable', phase: 'capture' },
};

test.each([
  [true, false, 'demo', 'Run agent-device debug crashes --session demo'],
  [
    false,
    true,
    'default',
    'Run agent-device logs clear --restart --session default, then agent-device open com.example.app --relaunch --session default, then agent-device logs path --session default (or agent-device logs read --session default for a remote daemon).',
  ],
  [false, false, 'demo', undefined],
] as const)(
  'a confirmed exit recommends only admitted evidence (crashes=%s, logs=%s, session=%s)',
  async (crashes, logs, address, hint) => {
    dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
    const appState = vi.fn(async () => ({ applicationState: 'notRunning' }));
    bindDevice.mockResolvedValue({
      operations: { appState },
      facts: {
        pullDebugCrashes: { available: crashes },
        appLogStart: { available: logs },
      },
    });
    const result = await openedApp(undefined, undefined, address);
    expect(appState).toHaveBeenCalledExactlyOnceWith({
      appBundleId: 'com.example.app',
      launchedAtMs: LAUNCHED_AT_MS,
      launchedPid: 4242,
    });
    expect(result).toMatchObject({
      ok: true,
      data: {
        warnings: [
          'earlier',
          hint
            ? `The session is open, but the app exited after launch. ${hint}`
            : 'The session is open, but the app exited after launch.',
        ],
        initialSnapshotError: {
          ...captureError,
          hint,
          details: {
            phase: 'capture',
            reason: 'app_exited_after_launch',
            snapshotReason: 'runner_unavailable',
          },
        },
      },
    });
    expect(sessionStore.get(address)?.appBundleId).toBe('com.example.app');
  },
);

test.each([
  ['Fatal error: boom', 'app exited after launch: Fatal error: boom. Run agent-device'],
  ['Scenes are required.', 'app exited after launch: Scenes are required. Run agent-device'],
])('a confirmed exit shows the reason that the platform read: %s', async (exitReason, warning) => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
  bindDevice.mockResolvedValue({
    operations: { appState: async () => ({ applicationState: 'notRunning', exitReason }) },
    facts: { pullDebugCrashes: { available: true }, appLogStart: { available: false } },
  });
  expect(await openedApp()).toMatchObject({
    ok: true,
    data: {
      warnings: ['earlier', expect.stringContaining(warning)],
      initialSnapshotError: { details: { reason: 'app_exited_after_launch', exitReason } },
    },
  });
});

test('the state read gets the deadline of the request', async () => {
  getRequestDeadlineMs.mockReturnValue(1_234);
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
  const appState = vi.fn(async () => ({ applicationState: 'notRunning' }));
  bindDevice.mockResolvedValue({
    operations: { appState },
    facts: { pullDebugCrashes: { available: true }, appLogStart: { available: false } },
  });
  await openedApp();
  expect(appState).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ launchedPid: 4242, requestDeadlineAtMs: 1_234 }),
  );
});

test('a thrown capture error also reports a confirmed exit without a prior reason', async () => {
  dispatchSnapshotViaRuntime.mockRejectedValue(new AppError('COMMAND_FAILED', 'capture failed'));
  bindDevice.mockResolvedValue({
    operations: { appState: async () => ({ applicationState: 'notRunning' }) },
    facts: { pullDebugCrashes: { available: true }, appLogStart: { available: false } },
  });
  expect(await openedApp()).toMatchObject({
    ok: true,
    data: { initialSnapshotError: { details: { reason: 'app_exited_after_launch' } } },
  });
});

test.each(['runningBackground', 'unknown', 'unreadable', 'unsupported'])(
  'a %s app state preserves the snapshot error and retry advice',
  async (state) => {
    dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
    const appState = vi.fn(async () => {
      if (state === 'unreadable') throw new Error('runner lost');
      return { applicationState: state };
    });
    bindDevice.mockResolvedValue({
      operations: state === 'unsupported' ? {} : { appState },
      facts: { pullDebugCrashes: { available: true }, appLogStart: { available: false } },
    });
    expect(await openedApp()).toMatchObject({
      ok: true,
      data: {
        initialSnapshotError: captureError,
        warnings: ['earlier', expect.stringContaining('agent-device snapshot -i')],
      },
    });
    expect(appState).toHaveBeenCalledTimes(state === 'unsupported' ? 0 : 1);
  },
);

test.each([{ launchConfirmation: 'unanswered' }, { launchConfirmationProbeFailure: 'runner' }])(
  'a launch URL awaiting confirmation keeps the prompt advice (%o)',
  async (confirmation) => {
    dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
    bindDevice.mockResolvedValue({
      operations: { appState: async () => ({ applicationState: 'notRunning' }) },
      facts: { pullDebugCrashes: { available: true }, appLogStart: { available: false } },
    });
    expect(await openedApp('com.example.app', confirmation)).toMatchObject({
      ok: true,
      data: {
        ...confirmation,
        initialSnapshotError: captureError,
        warnings: ['Check with alert get', expect.stringContaining('agent-device snapshot -i')],
      },
    });
    expect(bindDevice).not.toHaveBeenCalled();
  },
);

const launcherSnapshot = {
  nodes: [],
  androidSnapshot: {
    backend: 'android-helper',
    foregroundWindowPackage: 'com.android.launcher',
  },
};
const chooserSnapshot = {
  nodes: [],
  androidSnapshot: { backend: 'android-helper', systemSurfaceOnly: true },
};

function bindAndroidAppState(appState: () => Promise<{ applicationState?: string }>) {
  const read = vi.fn(appState);
  bindDevice.mockResolvedValue({
    operations: { appState: read },
    facts: { pullDebugCrashes: { available: false }, appLogStart: { available: true } },
  });
  return read;
}

test('a crash behind the launcher reports the exit instead of the launcher', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: launcherSnapshot });
  const appState = bindAndroidAppState(async () => ({ applicationState: 'notRunning' }));
  const result = await openedApp(undefined, undefined, 'demo', makeAndroidEmulator());
  expect(appState).toHaveBeenCalledExactlyOnceWith({
    appBundleId: 'com.example.app',
    launchedAtMs: LAUNCHED_AT_MS,
    launchedPid: 4242,
  });
  expect(result).toMatchObject({
    ok: true,
    data: {
      initialSnapshotError: {
        details: { reason: 'app_exited_after_launch' },
        hint: expect.stringContaining('logs clear --restart --session demo'),
      },
      warnings: ['earlier', expect.stringContaining('app exited after launch')],
    },
  });
  expect(result.ok && result.data).not.toHaveProperty('snapshot');
});

test('a crash that the launch already proved is reported without a state read', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: launcherSnapshot });
  const appState = bindAndroidAppState(async () => {
    throw new Error('exit records unreadable');
  });
  const result = await openedApp(
    undefined,
    undefined,
    'demo',
    makeAndroidEmulator(),
    null,
    'crash-dialog',
  );
  expect(result).toMatchObject({
    ok: true,
    data: { initialSnapshotError: { details: { reason: 'app_exited_after_launch' } } },
  });
  expect(appState).not.toHaveBeenCalled();
});

test.each([
  ['the system chooser', chooserSnapshot, async () => ({})],
  ['another app', launcherSnapshot, async () => ({})],
  [
    'another app and an unreadable state',
    launcherSnapshot,
    async () => {
      throw new Error('adb lost');
    },
  ],
])('without evidence of an exit, open keeps the snapshot of %s', async (_label, snapshot, read) => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: snapshot });
  const appState = bindAndroidAppState(read);
  expect(await openedApp(undefined, undefined, 'demo', makeAndroidEmulator())).toEqual({
    ok: true,
    data: { session: 'demo', appBundleId: 'com.example.app', warnings: ['earlier'], snapshot },
  });
  expect(appState).toHaveBeenCalledOnce();
});

test.each([
  ['with window data', [], { foregroundWindowPackage: 'com.example.app' }],
  ['without window data', [{ bundleId: 'com.example.app' }], {}],
  [
    'behind another app',
    [{ bundleId: 'com.example.app' }],
    { foregroundWindowPackage: 'com.example.other' },
  ],
])(
  'an Android snapshot of the opened app %s needs no state read',
  async (_label, nodes, metadata) => {
    dispatchSnapshotViaRuntime.mockResolvedValueOnce({
      ok: true,
      data: { nodes, androidSnapshot: metadata },
    });
    await openedApp(undefined, undefined, 'demo', makeAndroidEmulator());
    expect(bindDevice).not.toHaveBeenCalled();
  },
);

test('an Android owner that reports no launch is not asked how it ended', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValueOnce({ ok: true, data: launcherSnapshot });
  const result = await openedApp(undefined, undefined, 'demo', makeAndroidEmulator(), null);
  expect(result.ok && result.data?.snapshot).toBe(launcherSnapshot);
  expect(bindDevice).not.toHaveBeenCalled();
});

test('a bare URL never probes the previously opened app', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValueOnce({ ok: false, error: captureError });
  await openedApp('example://checkout');
  expect(bindDevice).not.toHaveBeenCalled();
});

test('a snapshot-capture failure never masks the successful open', async () => {
  // #1670 P1: the session EXISTS once open succeeded — returning the capture
  // error made a retry of the open fail with "close the current
  // session first". The response must stay ok, disclose the capture failure,
  // and tell the caller the session is usable.
  const snapshotFailure: DaemonResponse = {
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      message: 'capture failed',
      hint: 'Retry with --debug and inspect diagnostics log for details.',
      diagnosticId: 'diag-1',
      logPath: '/tmp/requests/req-1.ndjson',
      details: { reason: 'runner_unavailable' },
    },
  };
  dispatchSnapshotViaRuntime.mockResolvedValue(snapshotFailure);

  const result = await composeOpenWithInitialSnapshot({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: baseRequest({ positionals: ['Demo'] }),
    ref,
    logPath: '/tmp/daemon.log',
    sessionStore,
    launchedAtMs: LAUNCHED_AT_MS,
    openResponse: { ok: true, data: { session: 'default', warnings: ['pre-existing warning'] } },
    inspectFacts,
    bindDevice,
  });

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.data?.session).toBe('default');
    expect(result.data?.snapshot).toBeUndefined();
    // The FULL error shape survives — hint/details/diagnosticId/logPath, not
    // a code+message truncation.
    expect(result.data?.initialSnapshotError).toEqual({
      code: 'COMMAND_FAILED',
      message: 'capture failed',
      hint: 'Retry with --debug and inspect diagnostics log for details.',
      diagnosticId: 'diag-1',
      logPath: '/tmp/requests/req-1.ndjson',
      details: { reason: 'runner_unavailable' },
    });
    expect(result.data?.warnings).toEqual([
      'pre-existing warning',
      'The session is open, but the initial interactive snapshot failed (COMMAND_FAILED: capture failed). Run: agent-device snapshot -i',
    ]);
  }
});

test('a THROWN snapshot-capture failure never masks the successful open either', async () => {
  // The runtime dispatch rethrows ordinary capture/runner exceptions; an
  // escaped rejection would fail the whole open after the session was created
  // and wedge the retry on the existing session — same contract as a returned
  // { ok: false }: ok response, disclosed failure, usable session.
  dispatchSnapshotViaRuntime.mockRejectedValue(
    new AppError('COMMAND_FAILED', 'runner crashed mid-capture', {
      diagnosticId: 'diag-thrown-1',
    }),
  );

  const result = await composeOpenWithInitialSnapshot({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: baseRequest({ positionals: ['Demo'] }),
    ref,
    logPath: '/tmp/daemon.log',
    sessionStore,
    launchedAtMs: LAUNCHED_AT_MS,
    openResponse: { ok: true, data: { session: 'default' } },
    inspectFacts,
    bindDevice,
  });

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.data?.session).toBe('default');
    expect(result.data?.snapshot).toBeUndefined();
    const error = result.data?.initialSnapshotError as Record<string, unknown>;
    expect(error?.code).toBe('COMMAND_FAILED');
    expect(error?.message).toBe('runner crashed mid-capture');
    expect(error?.diagnosticId).toBe('diag-thrown-1');
    expect(result.data?.warnings).toEqual([
      'The session is open, but the initial interactive snapshot failed (COMMAND_FAILED: runner crashed mid-capture). Run: agent-device snapshot -i',
    ]);
  }
});

test.each([undefined, true])(
  'a replayed open does not record its composite snapshot (record=%s)',
  async (record) => {
    const realSnapshotRuntime = await vi.importActual<
      typeof import('../../../snapshot-runtime.ts')
    >('../../../snapshot-runtime.ts');
    dispatchSnapshotViaRuntime.mockImplementation(realSnapshotRuntime.dispatchSnapshotViaRuntime);
    sessionStore.update(ref, { scriptPublication: repairPublication('complete') });

    const result = await composeOpenWithInitialSnapshot({
      ...snapshotRuntimeFixture(),
      createCommandSurface: fakeCreateCommandSurface,
      req: baseRequest({
        flags: { record },
        positionals: ['Demo'],
        internal: { replayPlanStep: true },
      }),
      ref,
      logPath: '/tmp/daemon.log',
      sessionStore,
      launchedAtMs: LAUNCHED_AT_MS,
      openResponse: okOpenResponse,
    });

    expect(result).toMatchObject({ ok: true, data: { snapshot: { nodes: [] } } });
    expect(sessionStore.requireCurrent(ref).actions).toEqual([]);
  },
);

function bindAndroidStateAndLockScreen(options: {
  appState?: () => Promise<{ applicationState?: string }>;
  lockScreenStatus?: () => Promise<'locked' | 'unlocked'>;
}) {
  const appState = options.appState ? vi.fn(options.appState) : undefined;
  const lockScreenStatus = options.lockScreenStatus ? vi.fn(options.lockScreenStatus) : undefined;
  bindDevice.mockResolvedValue({
    operations: {
      ...(appState ? { appState } : {}),
      ...(lockScreenStatus ? { lockScreenStatus } : {}),
    },
    facts: { pullDebugCrashes: { available: false }, appLogStart: { available: true } },
  });
  return { appState, lockScreenStatus };
}

test('an Android system-surface-only snapshot on a locked screen reports device_locked', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: chooserSnapshot });
  const { appState, lockScreenStatus } = bindAndroidStateAndLockScreen({
    appState: async () => ({ applicationState: 'runningForeground' }),
    lockScreenStatus: async () => 'locked',
  });
  const result = await openedApp(undefined, undefined, 'demo', makeAndroidEmulator());
  expect(appState).toHaveBeenCalledOnce();
  expect(lockScreenStatus).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    ok: true,
    data: {
      session: 'demo',
      appBundleId: 'com.example.app',
      warnings: [
        'earlier',
        'The session is open, but the device screen is locked. Run agent-device lock-screen unlock --session demo',
      ],
      initialSnapshotError: {
        code: 'COMMAND_FAILED',
        message:
          'The device screen is locked, so the initial interactive snapshot does not show the app.',
        hint: 'Run agent-device lock-screen unlock --session demo',
        details: { reason: 'device_locked' },
      },
    },
  });
  expect(result.ok && result.data).not.toHaveProperty('snapshot');
});

test('a failed Android snapshot on a locked screen reports device_locked and keeps snapshotReason', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
  const { lockScreenStatus } = bindAndroidStateAndLockScreen({
    appState: async () => ({ applicationState: 'runningForeground' }),
    lockScreenStatus: async () => 'locked',
  });
  const result = await openedApp(undefined, undefined, 'demo', makeAndroidEmulator());
  expect(lockScreenStatus).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    ok: true,
    data: {
      warnings: [
        'earlier',
        'The session is open, but the device screen is locked. Run agent-device lock-screen unlock --session demo',
      ],
      initialSnapshotError: {
        ...captureError,
        hint: 'Run agent-device lock-screen unlock --session demo',
        details: {
          phase: 'capture',
          reason: 'device_locked',
          snapshotReason: 'runner_unavailable',
        },
      },
    },
  });
});

test('an Android system-surface-only snapshot on an unlocked screen keeps the snapshot', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: chooserSnapshot });
  const { lockScreenStatus } = bindAndroidStateAndLockScreen({
    appState: async () => ({ applicationState: 'runningForeground' }),
    lockScreenStatus: async () => 'unlocked',
  });
  expect(await openedApp(undefined, undefined, 'demo', makeAndroidEmulator())).toEqual({
    ok: true,
    data: {
      session: 'demo',
      appBundleId: 'com.example.app',
      warnings: ['earlier'],
      snapshot: chooserSnapshot,
    },
  });
  expect(lockScreenStatus).toHaveBeenCalledOnce();
});

test('an Android system-surface-only snapshot keeps the snapshot when lockScreenStatus throws', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: chooserSnapshot });
  const { lockScreenStatus } = bindAndroidStateAndLockScreen({
    appState: async () => ({ applicationState: 'runningForeground' }),
    lockScreenStatus: async () => {
      throw new Error('adb lost');
    },
  });
  expect(await openedApp(undefined, undefined, 'demo', makeAndroidEmulator())).toEqual({
    ok: true,
    data: {
      session: 'demo',
      appBundleId: 'com.example.app',
      warnings: ['earlier'],
      snapshot: chooserSnapshot,
    },
  });
  expect(lockScreenStatus).toHaveBeenCalledOnce();
});

test('a confirmed exit takes precedence over lockScreenStatus on a system-surface-only snapshot', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: true, data: chooserSnapshot });
  const { lockScreenStatus } = bindAndroidStateAndLockScreen({
    appState: async () => ({ applicationState: 'notRunning' }),
    lockScreenStatus: async () => 'locked',
  });
  const result = await openedApp(undefined, undefined, 'demo', makeAndroidEmulator());
  expect(result).toMatchObject({
    ok: true,
    data: { initialSnapshotError: { details: { reason: 'app_exited_after_launch' } } },
  });
  expect(lockScreenStatus).not.toHaveBeenCalled();
});

test('an appState rejection still runs lockScreenStatus and reports device_locked', async () => {
  dispatchSnapshotViaRuntime.mockResolvedValue({ ok: false, error: captureError });
  const { appState, lockScreenStatus } = bindAndroidStateAndLockScreen({
    appState: async () => {
      throw new Error('appState unavailable');
    },
    lockScreenStatus: async () => 'locked',
  });
  const result = await openedApp(undefined, undefined, 'demo', makeAndroidEmulator());
  expect(appState).toHaveBeenCalledOnce();
  expect(lockScreenStatus).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    ok: true,
    data: {
      warnings: [
        'earlier',
        'The session is open, but the device screen is locked. Run agent-device lock-screen unlock --session demo',
      ],
      initialSnapshotError: {
        ...captureError,
        hint: 'Run agent-device lock-screen unlock --session demo',
        details: {
          phase: 'capture',
          reason: 'device_locked',
          snapshotReason: 'runner_unavailable',
        },
      },
    },
  });
});
