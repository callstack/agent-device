import { formatPortableActionLine, parseReplayScriptDetailed } from '@agent-device/ad-script';
import {
  requireLocalMetroFixture,
  daemonPlatformServicesFixture,
} from '../../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi, beforeEach } from 'vitest';

import path from 'node:path';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonRequest } from '../../../../core/daemon-request.ts';
import type {
  OpenApplicationInput,
  OpenApplicationPreparationInput,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

const mockResolveTargetDevice = vi.hoisted(() => vi.fn());

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  const { selectionFromResolveTargetDevice } =
    await import('../../../../__tests__/support/device-selection-stub.ts');
  return {
    ...actual,
    resolveTargetDevice: mockResolveTargetDevice,
    resolveTargetDeviceSelection: vi.fn(selectionFromResolveTargetDevice(mockResolveTargetDevice)),
  };
});
vi.mock('../../../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));
vi.mock('@agent-device/platform-android/mechanics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/platform-android/mechanics')>();
  return {
    ...actual,
    activateAndroidTestIme: vi.fn(async () => ({ activated: false })),
    resolveAndroidPackageForOpen: vi.fn(async () => undefined),
  };
});
import {
  handleSessionCommands,
  mockBindDeviceRuntime,
} from '../../../../__tests__/support/handlers/session-command-harness.ts';
import {
  applyRuntimeHintsFixture,
  dispatchApplicationLifecycleEffect,
  resolveOpenTargetFixture,
} from '../../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { resolveAndroidPackageForOpen } from '@agent-device/platform-android/mechanics';
import {
  makeAndroidEmulator,
  makeSessionStore,
  noopInvoke,
} from './session-open-runtime.fixtures.ts';
import {
  mkdtempForTestSync,
  bindTestCommandHost,
  createTestHostEnvironment,
} from '@agent-device/test-kit';

bindTestCommandHost();

const mockDispatch = vi.mocked(dispatchApplicationLifecycleEffect);
const mockApplyRuntimeHints = vi.mocked(applyRuntimeHintsFixture);
const mockResolveAndroidPackage = vi.mocked(resolveAndroidPackageForOpen);
const mockResolveOpenTarget = vi.mocked(resolveOpenTargetFixture);
type BindDevice = Parameters<typeof handleSessionCommands>[0]['bindDevice'];

beforeEach(() => {
  vi.clearAllMocks();
  mockDispatch.mockImplementation(async () => ({}));
  mockResolveAndroidPackage.mockResolvedValue(undefined);
  mockResolveOpenTarget.mockReset();
});

async function runSessionCommand(
  sessionStore: ReturnType<typeof makeSessionStore>,
  req: Omit<DaemonRequest, 'token'>,
  bindDevice?: BindDevice,
): Promise<DaemonResponse> {
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', ...req },
    sessionName: req.session!,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
    bindDevice,
  });
  if (!response) throw new Error(`${req.command} was not handled`);
  return response;
}

function recordRuntimeHintApplies(): Array<{ appId?: string; host?: string; port?: string }> {
  const applies: Array<{ appId?: string; host?: string; port?: string }> = [];
  mockApplyRuntimeHints.mockImplementation(async ({ appId, values }) => {
    applies.push({ appId, host: values.metroHost, port: values.metroPort });
  });
  return applies;
}

test('unsupported forwarding fails before applying hints or launching the app', async () => {
  mockResolveTargetDevice.mockResolvedValue(makeAndroidEmulator());
  mockResolveAndroidPackage.mockResolvedValue('com.example.demo');
  const response = runSessionCommand(makeSessionStore(), {
    session: 'unsupported-route',
    command: 'open',
    positionals: ['com.example.demo'],
    flags: { platform: 'android', metroReverse: true },
    runtime: { metroHost: 'localhost', metroPort: 8085 },
  });
  await expect(response).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  expect(mockDispatch).not.toHaveBeenCalled();
  expect(mockApplyRuntimeHints).not.toHaveBeenCalled();
});

function bindMetro(
  create: () => Promise<() => Promise<void>>,
  observe?: (input: OpenApplicationInput) => void,
  provider = false,
): BindDevice {
  return async (device, use) => {
    const binding = await mockBindDeviceRuntime(device, use);
    return {
      ...binding,
      owner: provider ? providerRuntimeOwner('limrun', 'lease-a') : binding.owner,
      operations: {
        ...binding.operations,
        openApplication: async (input: OpenApplicationInput) => {
          observe?.(input);
          return binding.operations.openApplication(input);
        },
        prepareApplicationOpen: async (input: OpenApplicationPreparationInput) => {
          await binding.operations.prepareApplicationOpen(input);
          return { startMetroForward: create };
        },
      },
    };
  };
}

function metroSession() {
  const store = makeSessionStore();
  const session = 'metro-route';
  mockResolveTargetDevice.mockResolvedValue(makeAndroidEmulator());
  mockResolveAndroidPackage.mockResolvedValue('com.example.demo');
  const applies = recordRuntimeHintApplies();
  const open = (
    metroPort: number,
    create: () => Promise<() => Promise<void>>,
    beforeDispatch?: () => Promise<DaemonResponse | undefined>,
  ) =>
    runSessionCommand(
      store,
      {
        session,
        command: 'open',
        positionals: ['com.example.demo'],
        flags: { platform: 'android', metroReverse: true },
        runtime: { metroHost: 'localhost', metroPort },
        internal: beforeDispatch ? { openLifecycle: { beforeDispatch } } : undefined,
      },
      bindMetro(create),
    );
  const close = () =>
    runSessionCommand(store, { session, command: 'close', positionals: [], flags: {} });
  return { store, open, close, applies };
}

test('a failed launch releases its unpublished Metro route', async () => {
  const { open } = metroSession();
  mockDispatch.mockRejectedValueOnce(new Error('launch failed'));
  const close = vi.fn(async () => {});
  await expect(open(8085, async () => close)).rejects.toThrow('launch failed');
  expect(close).toHaveBeenCalledTimes(1);
});

// #5682: an open that replaces a single-route tunnel while the session already holds one loses the
// old route the moment the transport accepts the new one. A failed launch after that swap must
// report the route it lost, not a bare launch error.

test('a single-route replacement that fails after the swap names the route it lost', async () => {
  const store = makeSessionStore();
  const device = { ...makeAndroidEmulator(), platform: 'apple' as const, appleOs: 'ios' as const };
  mockResolveTargetDevice.mockResolvedValue(device);
  mockResolveAndroidPackage.mockResolvedValue('com.example.demo');
  const firstRelease = vi.fn(async () => {});
  const session = 'metro-tunnel';
  const open = (metroPort: number, create: () => Promise<() => Promise<void>>) =>
    runSessionCommand(
      store,
      {
        session,
        command: 'open',
        positionals: ['com.example.demo'],
        flags: { metroReverse: true },
        runtime: { metroHost: 'localhost', metroPort },
      },
      bindMetro(create, undefined, true),
    );
  expect(await open(8085, async () => firstRelease)).toMatchObject({ ok: true });
  mockDispatch.mockRejectedValueOnce(new Error('launch failed'));
  const failedCreate = vi.fn(async () => async () => {});
  await expect(open(8086, failedCreate)).rejects.toMatchObject({
    message: 'launch failed',
    details: {
      reason: 'metro_route_replacement_lost',
      lostPort: 8085,
      requestedPort: 8086,
    },
  });
  expect(firstRelease).toHaveBeenCalledTimes(1);
  expect(failedCreate).toHaveBeenCalledTimes(1);
  // The lost route is released exactly once: the failed open reported it and cleared the
  // session's stale record, so a later open and close release nothing more.
  expect(await open(8085, async () => async () => {})).toMatchObject({
    ok: true,
    data: { metroForwardedPort: 8085 },
  });
  expect(firstRelease).toHaveBeenCalledTimes(1);
  await runSessionCommand(store, { session, command: 'close', positionals: [], flags: {} });
  expect(firstRelease).toHaveBeenCalledTimes(1);
});

test('verified local Metro is acquired before dispatch, reused and released by session close', async () => {
  const { open, close, applies } = metroSession();
  const release = vi.fn(async () => {});
  const create = vi.fn(async () => release);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await open(8085, create)).toMatchObject({
      ok: true,
      data: { metroForwardedPort: 8085 },
    });
  }
  expect(applies).toHaveLength(2);
  expect(applies[0]).toMatchObject({ host: 'localhost', port: '8085' });
  expect(create).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  expect(await close()).toMatchObject({ ok: true });
  expect(release).toHaveBeenCalledTimes(1);
});

test(
  // #5682: a multi-route (adb reverse) transport keeps every route: the replaced port retires only
  // when the open commits. A failed publication leaves the session's previous forward active — the
  // record keeps it and no retirement ran — and a later committed open retires it.
  'a failed Metro replacement keeps the previous route active until a commit retires it',
  async () => {
    const { store, open, close } = metroSession();
    const previous = vi.fn(async () => {});
    const failed = vi.fn(async () => {});
    const retry = vi.fn(async () => {});
    expect(await open(8085, async () => previous)).toMatchObject({ ok: true });
    const failure = new Error('publication');
    // The failed open's provisional publish consumes one updateOpenDevice call; the final
    // publication's record swap then fails. forward.finish built the replacement route, but the
    // swap threw before the record carried it. The retirement runs only after a committed swap,
    // so this failed publication leaves the retained 8085 route untouched.
    const swap = vi.spyOn(store, 'updateOpenDevice');
    swap.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      throw failure;
    });
    const provisional = vi.fn(async () => {
      expect(failed).not.toHaveBeenCalled();
      return undefined;
    });
    await expect(open(8086, async () => failed, provisional)).rejects.toBe(failure);
    // The failed replacement released only its own new route: the retained 8085 close never ran.
    expect(provisional).toHaveBeenCalledTimes(1);
    expect(previous).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    // The session record still holds 8085: the failed open never reached the retirement.
    expect(store.get('metro-route')?.metroForward?.activePort).toBe(8085);
    expect(await open(8086, async () => retry)).toMatchObject({
      ok: true,
      data: { metroForwardedPort: 8086 },
    });
    // The retry reuses the retained 8085 route and commits the 8086 replacement, which retires
    // 8085 through the deferred retirement the failed open never reached.
    expect(retry).not.toHaveBeenCalled();
    expect(store.get('metro-route')?.metroForward?.activePort).toBe(8086);
    expect(await close()).toMatchObject({ ok: true });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    // Close releases the committed 8086 route; 8085 already retired through the retry's commit.
    expect(previous).toHaveBeenCalledTimes(1);
  },
);

test.each([true, undefined])(
  'nested open verifies the requested project before selecting a device (intent %s)',
  async (intent) => {
    const failure = Object.assign(new Error('unrelated project'), { code: 'COMMAND_FAILED' });
    requireLocalMetroFixture.mockRejectedValueOnce(failure);
    const create = vi.fn(async () => async () => {});
    const { store } = metroSession();
    const request = runSessionCommand(
      store,
      {
        command: 'open',
        session: 'metro-route',
        positionals: ['com.example.demo'],
        meta: { cwd: '/requested/project' },
        flags: { platform: 'android', metroReverse: intent },
        runtime: { metroPort: 8085, metroHost: intent ? 'localhost' : undefined },
        internal: { executionPlan: { remainingSteps: [] } },
      },
      bindMetro(create),
    );
    await expect(request).rejects.toBe(failure);
    expect(requireLocalMetroFixture).toHaveBeenCalledWith(8085, '/requested/project');
    expect(mockResolveTargetDevice).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
  },
);

test('failed cleanup preserves the launch error and retries before a new acquisition', async () => {
  const { open, close } = metroSession();
  const release = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
  mockDispatch.mockRejectedValueOnce(new Error('launch failed'));
  await expect(open(8085, async () => release)).rejects.toMatchObject({
    message: 'launch failed',
    details: { metroCleanupError: 'offline' },
  });
  expect(release).toHaveBeenCalledTimes(1);
  await open(8085, async () => {
    expect(release).toHaveBeenCalledTimes(2);
    return async () => {};
  });
  await close();
});

test('an inherited launch retains the route and recorded port-only replay rechecks and reacquires after close', async () => {
  const { store, open, close } = metroSession();
  const release = vi.fn(async () => {});
  const create = vi.fn(async () => release);
  await open(8085, create);
  const session = 'metro-route';
  const action = store.get(session)!.actions[0]!;
  const line = formatPortableActionLine(action);
  expect(line).toContain('--metro-port 8085');
  expect(line).not.toContain('--metro-host');
  expect(store.getRuntimeHints(session)?.hints.metroHost).toBe('localhost');
  await runSessionCommand(
    store,
    {
      session,
      command: 'open',
      positionals: action.positionals,
      flags: { platform: 'android', relaunch: true },
      runtime: { metroHost: 'localhost', metroPort: 8085 },
      internal: { inheritedOpenRuntime: true },
    },
    bindMetro(create),
  );
  expect(create).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  await close();
  expect(release).toHaveBeenCalledTimes(1);
  const [step] = parseReplayScriptDetailed(line).actions;
  const replay = () =>
    runSessionCommand(
      store,
      {
        session,
        command: 'open',
        positionals: step!.positionals,
        runtime: step!.runtime,
        flags: { platform: 'android' },
        internal: { replayPlanStep: true },
      },
      bindMetro(create),
    );
  requireLocalMetroFixture.mockRejectedValueOnce(new Error('wrong root'));
  await expect(replay()).rejects.toThrow('wrong root');
  expect(create).toHaveBeenCalledTimes(1);
  expect(await replay()).toMatchObject({ ok: true, data: { metroForwardedPort: 8085 } });
  expect(create).toHaveBeenCalledTimes(2);
  await close();
  expect(release).toHaveBeenCalledTimes(2);
});

test('failed close retains the published route for a retry', async () => {
  const { open, close } = metroSession();
  const release = vi.fn(async () => {}).mockRejectedValueOnce(new Error('inspection failed'));
  await open(8085, async () => release);
  await expect(close()).rejects.toMatchObject({ details: { failedSteps: ['metro_forward'] } });
  expect(release).toHaveBeenCalledTimes(1);
  expect(await close()).toMatchObject({ ok: true });
  expect(release).toHaveBeenCalledTimes(2);
});

test('close retries cleanup left by a failed second launch', async () => {
  const { open, close } = metroSession();
  const release = vi.fn(async () => {});
  const rollback = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
  await open(8085, async () => release);
  mockDispatch.mockRejectedValueOnce(new Error('launch failed'));
  await expect(open(8086, async () => rollback)).rejects.toMatchObject({
    message: 'launch failed',
    details: { metroCleanupError: 'offline' },
  });
  expect(await close()).toMatchObject({ ok: true });
  expect(rollback).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(1);
});

test('recorded manual localhost stays manual on replay', async () => {
  const { store, close } = metroSession();
  const session = 'metro-route';
  const create = vi.fn(async () => async () => {});
  const req = {
    session,
    command: 'open',
    positionals: ['com.example.demo'],
    flags: { platform: 'android' as const },
  };
  await runSessionCommand(
    store,
    { ...req, runtime: { metroHost: 'localhost', metroPort: 8085 } },
    bindMetro(create),
  );
  const line = formatPortableActionLine(store.get(session)!.actions[0]!);
  expect(line).toContain('--metro-host');
  await close();
  const [step] = parseReplayScriptDetailed(line).actions;
  expect(
    await runSessionCommand(
      store,
      { ...req, runtime: step!.runtime, internal: { replayPlanStep: true } },
      bindMetro(create),
    ),
  ).toMatchObject({ ok: true });
  expect(create).not.toHaveBeenCalled();
  expect(requireLocalMetroFixture).not.toHaveBeenCalled();
  await close();
});

test('remote open cannot request a daemon-local probe or forward', async () => {
  const { store } = metroSession();
  const create = vi.fn(async () => async () => {});
  await expect(
    runSessionCommand(
      store,
      {
        session: 'metro-route',
        command: 'open',
        positionals: ['com.example.demo'],
        flags: { metroReverse: true },
        runtime: { metroHost: 'localhost', metroPort: 8085 },
        internal: { publicNetworkOnly: true },
      },
      bindMetro(create),
    ),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(requireLocalMetroFixture).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

test('a returned recording refusal keeps its reason and defers the failed release', async () => {
  const { open, close } = metroSession();
  const release = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
  const refusal = {
    ok: false as const,
    error: {
      code: 'COMMAND_FAILED',
      message: 'recording refused',
      details: { reason: 'recording_refused' },
    },
  };
  expect(
    await open(
      8085,
      async () => release,
      async () => refusal,
    ),
  ).toMatchObject({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      message: 'recording refused',
      details: { reason: 'recording_refused', metroCleanupError: 'offline' },
    },
  });
  expect(mockDispatch).not.toHaveBeenCalled();
  await open(8085, async () => {
    expect(release).toHaveBeenCalledTimes(2);
    return async () => {};
  });
  await close();
});

test.each(['url', 'launchUrl'])(
  'a matching %s still reaches localhost after publication',
  async (kind) => {
    const { store, open, close } = metroSession();
    const release = vi.fn(async () => {});
    const create = vi.fn(async () => release);
    await open(8085, create);
    const url = 'http://localhost:8085/index.bundle';
    const response = await runSessionCommand(store, {
      session: 'metro-route',
      command: 'open',
      positionals: kind === 'url' ? [url] : ['com.example.demo'],
      flags: { platform: 'android' },
      runtime: kind === 'url' ? { metroHost: 'localhost', metroPort: 8085 } : { launchUrl: url },
    });
    expect(response.ok).toBe(true);
    await open(8085, create);
    expect(create).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    await close();
    expect(release).toHaveBeenCalledTimes(1);
  },
);

test.each([true, false])(
  'retirement drains failed routes independently (published failure %s)',
  async (failPublished) => {
    const { store, open, close } = metroSession();
    const release = vi.fn(async () => {});
    if (failPublished) release.mockRejectedValueOnce(new Error('published offline'));
    const rollback = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'));
    await open(8085, async () => release);
    mockDispatch.mockRejectedValueOnce(new Error('launch failed'));
    await expect(open(8086, async () => rollback)).rejects.toThrow('launch failed');
    await expect(close()).rejects.toMatchObject({
      details: {
        failedSteps: failPublished
          ? ['deferred_metro_forward', 'metro_forward']
          : ['deferred_metro_forward'],
      },
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(2);
    store.retire(store.lookup('metro-route')!);
    await store.retryMetroCleanup();
    await store.retryMetroCleanup();
    expect(rollback).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(failPublished ? 2 : 1);
  },
);

test.each([true, false])('opt-out survives hint merges and replay (URL %s)', async (initialUrl) => {
  const { store, close } = metroSession();
  const session = 'metro-route';
  const url = 'http://localhost:8085/page';
  const ports: Array<number | undefined> = [];
  const create = vi.fn(async () => async () => {});
  const binding = bindMetro(create, (input) => ports.push(input.execution.metroRoutePort));
  const req = {
    session,
    command: 'open',
    positionals: ['com.example.demo'],
    flags: { platform: 'android' as const },
  };
  await runSessionCommand(
    store,
    {
      ...req,
      flags: { ...req.flags, metroReverse: false },
      runtime: { metroPort: 8085, launchUrl: initialUrl ? url : undefined },
    },
    binding,
  );
  const line = formatPortableActionLine(store.get(session)!.actions[0]!);
  expect(line).toContain('--no-metro-reverse');
  const set = (flags: DaemonRequest['flags']) =>
    runSessionCommand(store, { session, command: 'runtime', positionals: ['set'], flags }, binding);
  expect(await set(req.flags)).toMatchObject({ ok: true });
  expect(await set({ launchUrl: 'http://LOCALHOST:8085/next' })).toMatchObject({ ok: true });
  expect(line).not.toContain('--metro-host');
  await runSessionCommand(store, { ...req, flags: { ...req.flags, relaunch: true } }, binding);
  await runSessionCommand(store, { ...req, positionals: ['com.example.demo', url] }, binding);
  expect(ports).toEqual([8085, 8085, undefined]);
  expect(await set({ launchUrl: 'http://localhost:9090/unrelated' })).toMatchObject({ ok: true });
  await runSessionCommand(store, req, binding);
  expect(ports.at(-1)).toBe(8085);
  expect(await set({ launchUrl: url })).toMatchObject({ ok: true });
  await runSessionCommand(store, req, binding);
  expect(ports.at(-1)).toBe(8085);
  expect(await set({ metroPort: 8086 })).toMatchObject({ ok: true });
  expect(await set({ metroPort: 8085 })).toMatchObject({ ok: true });
  await runSessionCommand(store, req, binding);
  expect(ports.at(-1)).toBeUndefined();
  await close();
  const [step] = parseReplayScriptDetailed(line).actions;
  expect(step!.flags.metroReverse).toBe(false);
  const replay = () =>
    runSessionCommand(
      store,
      {
        ...req,
        flags: { ...req.flags, ...step!.flags },
        runtime: step!.runtime,
        internal: { replayPlanStep: true },
      },
      binding,
    );
  requireLocalMetroFixture.mockRejectedValueOnce(new Error('wrong project'));
  await expect(replay()).rejects.toThrow('wrong project');
  expect(ports).toHaveLength(6);
  await replay();
  expect(ports.at(-1)).toBe(8085);
  expect(
    await runSessionCommand(
      store,
      { session, command: 'runtime', positionals: ['clear'], flags: {} },
      binding,
    ),
  ).toMatchObject({ ok: true });
  expect(store.getRuntimeHints(session)).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  await close();
});

test('close releases all mixed-port Android reverses, retrying only failed removals', async () => {
  const { store, open, close } = metroSession();
  const first = vi.fn(async () => {});
  const second = vi.fn(async () => {});
  const third = vi.fn(async () => {});
  await open(8085, async () => first);
  const routes: Array<number | undefined> = [];
  const switchPort = (metroPort: number, release: () => Promise<void>) =>
    runSessionCommand(
      store,
      {
        session: 'metro-route',
        command: 'open',
        positionals: ['com.example.demo'],
        flags: { platform: 'android', metroReverse: true },
        runtime: { metroPort, launchUrl: 'http://localhost:' + (metroPort - 1) + '/page' },
      },
      bindMetro(
        async () => release,
        (input) => routes.push(input.execution.metroRoutePort),
      ),
    );
  expect(await switchPort(8086, second)).toMatchObject({ ok: true });
  expect(await switchPort(8087, third)).toMatchObject({ ok: true });
  expect(routes).toEqual([8085, 8086]);
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  first.mockRejectedValueOnce(new Error('offline'));
  await expect(close()).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'session_cleanup_incomplete', failedSteps: ['metro_forward'] },
  });
  expect(await close()).toMatchObject({ ok: true });
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(1);
  expect(third).toHaveBeenCalledTimes(1);
});
