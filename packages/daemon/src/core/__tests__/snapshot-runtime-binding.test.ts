import { platformRequestScopeFixture } from '../../__tests__/support/unavailable-device-runtime-gateway.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { expect, test, vi } from 'vitest';
import { resolveSnapshotRuntimePlan } from '@agent-device/contracts/platform-runtime-operations';
import { IOS_SIMULATOR } from '@agent-device/test-kit';
import { makeAndroidSession, makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import type { BindDeviceRuntime, InspectDeviceRuntimeFacts } from '../request-runtime-binding.ts';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  PLATFORM_RUNTIME_REASONS,
  unavailableFact,
} from '@agent-device/contracts/platform-runtime';
import {
  admitAndBindSnapshotCapture,
  resolveBoundSnapshotCaptureRuntime,
} from '../snapshot-runtime-binding.ts';
import type { DaemonRequest } from '../daemon-request.ts';
import { snapshotRuntimeFixture } from '../../__tests__/support/snapshot-runtime-fixture.ts';
import { ensureDeviceReady } from '../device/device-ready.ts';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import type { SessionState } from '../session-state.ts';
import { markSessionSnapshotOutdated } from '../ref-frame.ts';
import {
  clearAndroidSnapshotFreshness,
  markAndroidSnapshotFreshness,
} from '../session-snapshot-freshness.ts';
import { markDeferredInteractionOutcome } from '../deferred-interaction-outcome.ts';

vi.mock('../device/device-ready.ts', () => ({ ensureDeviceReady: vi.fn(async () => {}) }));

const mockEnsureDeviceReady = vi.mocked(ensureDeviceReady);

// The owning interface (ADR 0019 §9): one plan, one facts-first admission, one bind — and the
// bind target is whatever the admission was minted for, read back by token identity. The binder
// itself is module-private; this is its only entry.
test('the owning interface binds exactly the session device the facts were admitted for', async () => {
  const { inspectFacts, bindDevice } = snapshotRuntimeFixture();
  const boundDevices: DeviceInfo[] = [];
  const recordingBind: BindDeviceRuntime = async (device, use) => {
    boundDevices.push(device);
    return await bindDevice(device, use);
  };
  const sessionStore = makeSessionStore();
  // An active app: the fixture admits captureSnapshot for a local iOS simulator only with one.
  sessionStore.publish(
    'bind-test',
    makeIosSession('bind-test', { device: IOS_SIMULATOR, appBundleId: 'com.example.app' }),
  );
  const req: DaemonRequest = {
    command: 'snapshot',
    positionals: [],
    session: 'bind-test',
    token: 'test-token',
  };

  const resolved = await resolveBoundSnapshotCaptureRuntime(
    {
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req,
      sessionName: 'bind-test',
      logPath: '/tmp/bind-test.log',
      sessionStore,
      inspectFacts,
      bindDevice: recordingBind,
    },
    'snapshot',
  );

  expect(resolved.ok).toBe(true);
  expect(boundDevices).toEqual([IOS_SIMULATOR]);
});

test('sessionless capture readiness follows runtime binding', async () => {
  const fixture = snapshotRuntimeFixture();
  const events: string[] = [];
  mockEnsureDeviceReady.mockReset();
  mockEnsureDeviceReady.mockImplementation(async () => {
    events.push('ready');
  });
  const recordingBind: BindDeviceRuntime = async (device, use) => {
    events.push('bind');
    return await fixture.bindDevice(device, use);
  };

  const resolved = await admitAndBindSnapshotCapture({
    platformServices: daemonPlatformServicesFixture(),
    command: 'snapshot',
    device: IOS_SIMULATOR,
    sessionAddress: undefined,
    plan: resolveSnapshotRuntimePlan({ customActions: false, hasActiveApp: true }),
    inspectFacts: fixture.inspectFacts,
    bindDevice: recordingBind,
    readinessScope: platformRequestScopeFixture(),
  });

  expect(resolved.ok).toBe(true);
  expect(events).toEqual(['bind', 'ready']);
});

test('snapshot and diff shorten idle only when every observation guard still holds at capture', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const cases: {
    name: string;
    apple?: boolean;
    beforeCapture?: (session: SessionState) => void;
    short: boolean;
  }[] = [
    { name: 'current Android observation at the 500 ms boundary', short: true },
    { name: 'non-Android observation', apple: true, short: false },
    {
      name: 'no stored tree',
      beforeCapture: (session) => {
        session.snapshot = undefined;
      },
      short: false,
    },
    { name: 'retired observation', beforeCapture: markSessionSnapshotOutdated, short: false },
    {
      name: '499 ms old observation',
      beforeCapture: (session) => {
        session.snapshot = { nodes: [], createdAt: now - 499 };
      },
      short: false,
    },
    {
      name: 'active freshness recovery',
      beforeCapture: (session) => {
        markAndroidSnapshotFreshness(session, 'press');
      },
      short: false,
    },
    {
      name: 'pending gesture stabilization without freshness recovery',
      beforeCapture: (session) => {
        markDeferredInteractionOutcome({
          session,
          command: 'scroll',
          positionals: ['down'],
          flags: undefined,
        });
        clearAndroidSnapshotFreshness(session);
      },
      short: false,
    },
  ];
  try {
    for (const command of ['snapshot', 'diff'] as const) {
      for (const scenario of cases) {
        const fixture = snapshotRuntimeFixture();
        const capture = vi.fn<(input: CaptureSnapshotInput) => Promise<SnapshotResult>>(async () =>
          scenario.apple
            ? { backend: 'xctest', producer: 'simulator-ax-bridge', nodes: [] }
            : { backend: 'android', producer: 'android-uiautomator', nodes: [] },
        );
        const bindDevice: BindDeviceRuntime = async (device, use) => {
          const runtime = await fixture.bindDevice(device, use);
          return {
            ...runtime,
            operations: {
              ...runtime.operations,
              captureSnapshot: capture,
              captureSnapshotWithoutActiveApp: capture,
            },
          };
        };
        const make = scenario.apple ? makeIosSession : makeAndroidSession;
        const sessionStore = makeSessionStore();
        sessionStore.publish(
          'idle-policy',
          make('idle-policy', {
            appBundleId: 'com.example.app',
            snapshot: { nodes: [], createdAt: now - 500 },
          }),
        );
        const resolved = await resolveBoundSnapshotCaptureRuntime(
          {
            createCommandSurface: fakeCreateCommandSurface,
            platformServices: fixture.platformServices,
            req: { command, positionals: [], session: 'idle-policy', token: 'test-token' },
            sessionName: 'idle-policy',
            logPath: '/tmp/idle-policy.log',
            sessionStore,
            inspectFacts: fixture.inspectFacts,
            bindDevice,
          },
          command,
        );
        expect(resolved.ok, scenario.name).toBe(true);
        if (!resolved.ok || !resolved.session) throw new Error('Expected a bound app session');
        scenario.beforeCapture?.(resolved.session);
        await resolved.captureSnapshot();
        expect(capture, scenario.name).toHaveBeenCalledOnce();
        expect(
          capture.mock.calls[0]?.[0].options?.captureBasis,
          `${command}: ${scenario.name}`,
        ).toBe(scenario.short ? 'unchanged-since-observation' : undefined);
      }
    }
  } finally {
    clock.mockRestore();
  }
});

test('audit binds the heuristic capture alone on an owner without a native audit', async () => {
  for (const make of [makeAndroidSession, makeIosSession]) {
    const fixture = snapshotRuntimeFixture();
    const sessionStore = makeSessionStore();
    sessionStore.publish('audit', make('audit', { appBundleId: 'com.example.app' }));
    const resolved = await resolveBoundSnapshotCaptureRuntime(
      {
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: fixture.platformServices,
        req: { command: 'audit', session: 'audit', positionals: [], token: 'test-token' },
        sessionName: 'audit',
        logPath: '/tmp/audit.log',
        inspectFacts: fixture.inspectFacts,
        sessionStore,
        bindDevice: fixture.bindDevice,
      },
      'audit',
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('Expected a bound audit capture');
    expect(resolved.accessibilityAudit).toBeUndefined();
  }
});

// The text snapshot folds the software keyboard only on these facts, so each must follow the owner's
// own operation fact, not the presence of an implementation on the binding.
test('the capture carries each keyboard route fact only when the owner facts serve that operation', async () => {
  const fixture = snapshotRuntimeFixture();
  // Binding them must not press a key; a call would throw out of the capture.
  const refuseCall = (operation: string) => async (): Promise<never> => {
    throw new Error(`${operation} must not run during a snapshot bind`);
  };
  const fact = (served: boolean) =>
    served
      ? { available: true as const }
      : unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason);
  const admitAndBind = async (served: { enter: boolean; dismiss: boolean }) => {
    const inspectFacts: InspectDeviceRuntimeFacts = async (device) => {
      const facts = await fixture.inspectFacts(device);
      return {
        ...facts,
        operations: {
          ...facts.operations,
          keyboardEnter: fact(served.enter),
          keyboardDismiss: fact(served.dismiss),
        },
      };
    };
    const bindDevice: BindDeviceRuntime = async (device, use) =>
      narrowDeviceBinding(
        {
          device,
          owner: localRuntimeOwner(device.platform),
          facts: await inspectFacts(device),
          operations: {
            captureSnapshot: async () => ({ nodes: [] }) as unknown as SnapshotResult,
            keyboardEnter: refuseCall('keyboardEnter'),
            keyboardDismiss: refuseCall('keyboardDismiss'),
          },
          [Symbol.asyncDispose]: async () => {},
        },
        use,
      );
    return await admitAndBindSnapshotCapture({
      platformServices: daemonPlatformServicesFixture(),
      command: 'snapshot',
      device: IOS_SIMULATOR,
      sessionAddress: undefined,
      plan: resolveSnapshotRuntimePlan({ customActions: false, hasActiveApp: true }),
      inspectFacts,
      bindDevice,
      readinessScope: platformRequestScopeFixture(),
    });
  };

  const refused = await admitAndBind({ enter: false, dismiss: false });
  expect(refused.ok).toBe(true);
  expect(refused.ok && 'keyboardEnterServed' in refused).toBe(false);
  expect(refused.ok && 'keyboardDismissServed' in refused).toBe(false);

  const enterOnly = await admitAndBind({ enter: true, dismiss: false });
  expect(enterOnly.ok && enterOnly.keyboardEnterServed).toBe(true);
  expect(enterOnly.ok && 'keyboardDismissServed' in enterOnly).toBe(false);

  const both = await admitAndBind({ enter: true, dismiss: true });
  expect(both.ok && both.keyboardEnterServed).toBe(true);
  expect(both.ok && both.keyboardDismissServed).toBe(true);

  const dismissOnly = await admitAndBind({ enter: false, dismiss: true });
  expect(dismissOnly.ok && dismissOnly.keyboardDismissServed).toBe(true);
  expect(dismissOnly.ok && 'keyboardEnterServed' in dismissOnly).toBe(false);
});

test.each(['springboard', 'frontmost-app'] as const)(
  'admits iOS snapshot binding without appBundleId on --surface %s and forwards surface',
  async (surface) => {
    const fixture = snapshotRuntimeFixture();
    const capture = vi.fn<(input: CaptureSnapshotInput) => Promise<SnapshotResult>>(async () => ({
      backend: 'xctest',
      producer: 'apple-runner',
      nodes: [],
    }));
    const sessionStore = makeSessionStore();
    const session = `ios-${surface}`;
    sessionStore.publish(
      session,
      makeIosSession(session, { device: IOS_SIMULATOR, appBundleId: undefined, surface }),
    );
    const resolved = await resolveBoundSnapshotCaptureRuntime(
      {
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: fixture.platformServices,
        req: { command: 'snapshot', positionals: [], session, token: 't' },
        sessionName: session,
        logPath: `/tmp/${session}.log`,
        sessionStore,
        inspectFacts: fixture.inspectFacts,
        bindDevice: async (device, use) => {
          const bound = await fixture.bindDevice(device, use);
          return { ...bound, operations: { ...bound.operations, captureSnapshot: capture } };
        },
      },
      'snapshot',
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await resolved.captureSnapshot();
    expect(capture.mock.calls[0]?.[0]).toMatchObject({
      options: { surface },
      execution: { surface },
    });
  },
);
