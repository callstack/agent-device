import {
  daemonPlatformServicesFixture,
  resolveSessionAppBundleIdForTargetFixture,
} from '../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi } from 'vitest';
import * as path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import {
  keyboardRuntimeOperationFacts,
  type KeyboardDismissResult,
} from '@agent-device/contracts/keyboard-runtime';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  type DeviceBinding,
  type RuntimeFacts,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import { deviceShape, type DeviceInfo } from '@agent-device/kernel/device';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import {
  mockDispatch,
  mockResolveTargetDevice,
  mockEnsureDeviceReady,
  makeSessionStore,
  makeSession,
  noopInvoke,
} from '../../../__tests__/support/handlers/session-test-harness.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import { refFrameState } from '../../../core/ref-frame.ts';
import { createPlatformRequestScope } from '../../../core/platform-request-scope.ts';
import { resolveBoundKeyboardRuntime } from '../../keyboard-runtime.ts';
import {
  createUnavailableRuntimeFactsForTest,
  mkdtempForTestSync,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { makeIosSession } from '../../../__tests__/support/session-factories.ts';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

const available = Object.freeze({ available: true } as const);
const keyboardFamilyDenial = Object.freeze({
  available: false,
  reason: 'owner-capability-missing' as const,
});

const mockResolveSessionAppBundleId = vi.mocked(resolveSessionAppBundleIdForTargetFixture);

test.each(['rebuild', 'retire'] as const)(
  'app-event metadata and action stay in the admitted lifetime across %s',
  async (transition) => {
    vi.stubEnv('AGENT_DEVICE_IOS_APP_EVENT_URL_TEMPLATE', 'https://example.test/{event}');
    // The event URL's app identity is a canned per-case answer at the services port (what the
    // real open-target rule answers for a web URL is pinned in the composition lane); this
    // suite pins the daemon's admitted-lifetime behavior around it.
    mockResolveSessionAppBundleId.mockResolvedValue('com.apple.mobilesafari');
    try {
      const sessionStore = makeSessionStore();
      const address = 'cwd:held-app-event:default';
      const ref = sessionStore.publish(address, makeIosSession('default'));
      const device = ref.session.device;
      mockResolveTargetDevice.mockResolvedValue(device);
      const owner = localRuntimeOwner(device.platform);
      const base = createUnavailableRuntimeFactsForTest(device, owner);
      const facts = {
        ...base,
        operations: { ...base.operations, triggerAppEvent: available, ensureReady: available },
      };
      let start!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const binding: DeviceBinding<PlatformRuntimeOperations> = {
        device,
        owner,
        facts,
        operations: {
          ensureReady: async () => device,
          triggerAppEvent: async () => {
            start();
            await released;
          },
        },
        [Symbol.asyncDispose]: async () => {},
      };
      const running = handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: daemonPlatformServicesFixture(),
        req: {
          token: 't',
          session: 'default',
          command: 'trigger-app-event',
          positionals: ['ready'],
          flags: {},
        },
        sessionName: address,
        sessionStore,
        logPath: '/tmp/daemon.log',
        invoke: noopInvoke,
        inspectFacts: async () => facts,
        bindDevice: async (_device, use) => narrowDeviceBinding(binding, use),
      });
      await started;
      let current = ref.session;
      if (transition === 'rebuild')
        current = sessionStore.update(ref, {
          actions: [],
          trace: {
            outPath: '/latest.trace',
            startedAt: 1,
            owner: { tenantId: undefined, leaseVerifier: null },
          },
        });
      else {
        sessionStore.retire(ref);
        current = sessionStore.publish(address, makeIosSession('default')).session;
      }
      release();
      if (transition === 'rebuild') {
        expect(await running).toMatchObject({ ok: true });
        expect(sessionStore.requireCurrent(ref).trace).toEqual(current.trace);
        expect(sessionStore.requireCurrent(ref).appBundleId).toBe('com.apple.mobilesafari');
        expect(current.actions.map((action) => action.command)).toEqual(['trigger-app-event']);
        expect(ref.session.actions).toEqual([]);
      } else {
        await expect(running).rejects.toMatchObject({
          details: { reason: 'session_lifetime_ended' },
        });
        expect(sessionStore.get(address)).toBe(current);
        expect(current.appBundleId).toBeUndefined();
        expect(current.actions).toEqual([]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

/** Admits every keyboard operation so the ADR 0014 seam runs on real admission, not a rejection.
 * `keyboardDismiss` is overridable so a test can force the invocation itself to reject, proving
 * the frame expires before the mutating call runs rather than only after it resolves. */
function keyboardCapableRuntime(
  device: DeviceInfo,
  overrides?: Readonly<{ keyboardDismiss?: () => Promise<KeyboardDismissResult> }>,
) {
  const facts: RuntimeFacts<PlatformRuntimeOperations> = {
    device: { ...deviceShape(device), providerMode: 'local' },
    operations: keyboardRuntimeOperationFacts({
      unsupported: keyboardFamilyDenial,
      status: available,
      dismiss: available,
      enter: available,
    }) as RuntimeFacts<PlatformRuntimeOperations>['operations'],
  };
  const binding = {
    device,
    owner: localRuntimeOwner(device.platform),
    facts,
    operations: {
      keyboardStatus: async () => ({ kind: 'ime-probe', visible: false }),
      keyboardDismiss:
        overrides?.keyboardDismiss ??
        (async () => ({ kind: 'ime-probe', dismissed: true, visible: false })),
      keyboardEnter: async () => ({ kind: 'visibility-echo' }),
    },
    [Symbol.asyncDispose]: async () => {},
  } satisfies DeviceBinding<PlatformRuntimeOperations>;
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async () => facts);
  const bindDevice = vi.fn(async (_device, use) =>
    narrowDeviceBinding(binding, use),
  ) as unknown as BindDeviceRuntime;
  return { inspectFacts, bindDevice };
}

test('keyboard dismiss crosses the ADR 0014 seam while keyboard status preserves the frame', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'kb';
  const device: SessionState['device'] = {
    platform: 'apple',
    id: 'sim-1',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    booted: true,
  };
  mockResolveTargetDevice.mockResolvedValue(device);
  mockDispatch.mockResolvedValue({});
  const logPath = path.join(mkdtempForTestSync('daemon'), 'daemon.log');
  const { inspectFacts, bindDevice } = keyboardCapableRuntime(device);

  // dismiss mutates the device → frame expires.
  const dismissRef = sessionStore.publish(sessionName, makeSession(sessionName, device));
  await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'keyboard',
      positionals: ['dismiss'],
      flags: {},
    },
    sessionName,
    logPath,
    sessionStore,
    invoke: noopInvoke,
    inspectFacts,
    bindDevice,
  });
  expect(refFrameState(sessionStore.get(sessionName)!)).toBe('expired');

  // status is a read-only probe → frame preserved (undefined === active).
  sessionStore.retire(dismissRef);
  sessionStore.publish(sessionName, makeSession(sessionName, device));
  await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'keyboard',
      positionals: ['status'],
      flags: {},
    },
    sessionName,
    logPath,
    sessionStore,
    invoke: noopInvoke,
    inspectFacts,
    bindDevice,
  });
  expect(refFrameState(sessionStore.get(sessionName)!)).toBe('active');
});

// ADR 0014 requires the frame to expire immediately before the mutating call, with no
// success-only rollback. The inner assertion pins the exact pre-invocation seam — the frame must
// already be expired by the time the mutating call is reached, not just eventually after the
// whole dispatch settles.
test('keyboard dismiss expires the frame before the invocation runs, even when it rejects', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'kb-reject';
  const device: SessionState['device'] = {
    platform: 'apple',
    id: 'sim-2',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    booted: true,
  };
  mockResolveTargetDevice.mockResolvedValue(device);
  const logPath = path.join(mkdtempForTestSync('daemon'), 'daemon.log');
  const { inspectFacts, bindDevice } = keyboardCapableRuntime(device, {
    keyboardDismiss: () => {
      expect(refFrameState(sessionStore.get(sessionName)!)).toBe('expired');
      return Promise.reject(new AppError('COMMAND_FAILED', 'runner timed out'));
    },
  });

  sessionStore.publish(sessionName, makeSession(sessionName, device));
  await expect(
    handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: sessionName,
        command: 'keyboard',
        positionals: ['dismiss'],
        flags: {},
      },
      sessionName,
      logPath,
      sessionStore,
      invoke: noopInvoke,
      inspectFacts,
      bindDevice,
    }),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(refFrameState(sessionStore.get(sessionName)!)).toBe('expired');
});

test('keyboard requires an active session or explicit device selector', async () => {
  const sessionStore = makeSessionStore();
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'keyboard',
      positionals: ['status'],
      flags: {},
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(
      /keyboard requires an active session or an explicit device selector/i,
    );
  }
});

test('keyboard dismiss requires active iOS session for explicit selectors', async () => {
  const sessionStore = makeSessionStore();

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'keyboard',
      positionals: ['dismiss'],
      flags: { platform: 'ios', device: 'iPhone 17 Pro' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('SESSION_NOT_FOUND');
    expect(response.error.message).toMatch(/requires an active session/i);
  }
});

test('keyboard press requires an app even when an iOS device is selected', async () => {
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'keyboard',
      positionals: ['press', 'tab'],
      flags: { platform: 'ios', device: 'iPhone 17 Pro' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore: makeSessionStore(),
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      details: { reason: 'keyboard_press_app_session_required', dispatched: 'no' },
    },
  });
});

test.each([true, false])(
  'VoiceOver requires a bound app even with selectors (session exists %s)',
  async (exists) => {
    const sessionStore = makeSessionStore();
    if (exists) sessionStore.publish('default', makeIosSession('default'));
    mockResolveTargetDevice.mockClear();

    const response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: 'default',
        command: 'voiceover',
        positionals: [],
        flags: { platform: 'ios', device: 'iPhone 17 Pro' },
      },
      sessionName: 'default',
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      sessionStore,
      invoke: noopInvoke,
    });

    expect(response).toMatchObject({
      ok: false,
      error: exists
        ? { code: 'INVALID_ARGS', details: { reason: 'session_app_required' } }
        : { code: 'SESSION_NOT_FOUND' },
    });
    expect(mockResolveTargetDevice).not.toHaveBeenCalled();
  },
);

test.each([
  ['enter', true, 'simulator', 0, false],
  ['return', true, 'simulator', 0, false],
  ['status', true, 'simulator', 1, false],
  ['dismiss', true, 'simulator', 1, false],
  ['enter', false, 'simulator', 1, false],
  ['enter', true, 'device', 1, false],
  ['enter', true, 'simulator', 1, true],
] as const)(
  'keyboard %s with app=%s on %s runs readiness %i times (leased=%s)',
  async (action, app, kind, expected, leased) => {
    const sessionStore = makeSessionStore();
    const sessionName = 'keyboard-ready';
    const leaseId = '0123456789abcdef0123456789abcdef';
    const device: DeviceInfo = {
      platform: 'apple',
      appleOs: 'ios',
      id: 'keyboard-ready-' + action + '-' + kind + '-' + app,
      name: 'iPhone',
      kind,
      booted: true,
    };
    sessionStore.publish(sessionName, {
      ...makeSession(sessionName, device),
      appBundleId: app ? 'com.example.test' : undefined,
      lease: leased
        ? {
            backend: 'ios-simulator',
            leaseId,
            leaseProvider: 'proxy',
            tenantId: 'tenant',
            runId: 'run',
            deviceKey: device.id,
          }
        : undefined,
    });
    mockResolveTargetDevice.mockResolvedValue(device);
    const response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: sessionName,
        command: 'keyboard',
        positionals: [action],
        flags: leased ? { leaseId } : {},
      },
      sessionName,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      sessionStore,
      invoke: noopInvoke,
      ...keyboardCapableRuntime(device),
    });
    expect(response?.ok).toBe(true);
    expect(mockEnsureDeviceReady).toHaveBeenCalledTimes(expected);
  },
);

test.each(['abort', 'deadline'])(
  'simulator Return rejects %s during binding before exposing execution',
  async (reason) => {
    const device: DeviceInfo = {
      platform: 'apple',
      appleOs: 'ios',
      kind: 'simulator',
      id: 'sim-return',
      name: 'iPhone',
      booted: true,
    };
    const { inspectFacts, bindDevice } = keyboardCapableRuntime(device);
    const controller = new AbortController();
    const failure = new Error(reason);
    let bound = false;
    await expect(
      resolveBoundKeyboardRuntime({
        device,
        hasLocalAppSession: true,
        positionals: ['enter'],
        inspectFacts,
        platformServices: daemonPlatformServicesFixture(),
        bindDevice: async (target, use, cache) => {
          const runtime = await bindDevice(target, use, cache);
          bound = true;
          if (reason === 'abort') controller.abort(failure);
          return runtime;
        },
        readinessScope: {
          ...createPlatformRequestScope({
            token: 't',
            session: 'kb',
            command: 'keyboard',
            positionals: ['enter'],
          }),
          signal: controller.signal,
          checkDeadline: () => {
            if (bound && reason === 'deadline') throw failure;
          },
        },
      }),
    ).rejects.toBe(failure);
    expect(bound).toBe(true);
  },
);
