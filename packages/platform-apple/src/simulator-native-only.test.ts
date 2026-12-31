import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import type { SnapshotSourceOutcome } from '@agent-device/capture-kit/snapshot-source-channel';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { bindTestCommandHost } from '@agent-device/test-kit';
import { captureSimulatorScreenshotWithFallback } from './core/screenshot.ts';
import { setAppleRunnerHostEnvironment } from './core/runner-owner-state.ts';
import * as foldHelper from './foldable/fold-helper.ts';
import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import {
  COMING_UP,
  coldSimulatorLifecycleHost,
  LAUNCH_URL,
  launchUrlInput,
  launchUrlSimulator,
  OBSERVABLE,
  openInput,
  simulator,
  simulatorHost,
  tvOsSimulator,
} from './lifecycle.fixtures.ts';
import { ensureAppleReady } from './readiness/runtime.ts';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import { bindAppleSnapshotRuntime } from './runtime-snapshot.ts';
import { createApplePlatformRuntime } from './runtime.ts';
import { NATIVE_PHONE_INPUT, isNativeOnlyIosSimulator } from './simulator-native-only.ts';
import {
  bridgeAcquisition,
  bridgePresentingHost,
  input,
  ios,
  runnerResult,
  sourceReturning,
  surfaceHostPresent,
  target,
  targetsResolvedBy,
} from './snapshot-route.fixtures.ts';
import { createAppleSnapshotRoute } from './snapshot-route.ts';
import { createSimulatorSnapshotTargetResolver } from './snapshot-target.ts';
import type { SimulatorSnapshotSource } from './snapshot-source-facade.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from './core/tool-provider.ts';

bindTestCommandHost();

const FLAG = 'AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY';
const setMode = (value: string | undefined) =>
  setAppleRunnerHostEnvironment({ env: { ...process.env, [FLAG]: value }, cwd: process.cwd() });

beforeEach(() => setMode('1'));
afterEach(() => setMode(undefined));

const ipad: DeviceInfo = { ...ios, appleOs: 'ipados', name: 'iPad' };
const iphone: DeviceInfo = {
  ...ios,
  kind: 'device',
  iosPhysicalDeviceBackend: 'coredevice',
};

test('only a local iPhone or iPad simulator is native-only, and only when the daemon opts in', async () => {
  const mac: DeviceInfo = { ...ios, appleOs: 'macos', kind: 'device', target: 'desktop' };
  const visionOs: DeviceInfo = { ...ios, appleOs: 'visionos' };
  expect([ios, ipad].map(isNativeOnlyIosSimulator)).toEqual([true, true]);
  expect([iphone, tvOsSimulator, mac, visionOs].map(isNativeOnlyIosSimulator)).toEqual([
    false,
    false,
    false,
    false,
  ]);
  const provider = { hasLiveSession: () => true, runCommand: async () => ({}) };
  await withAppleRunnerProvider(provider, { deviceId: ios.id }, async () => {
    expect(isNativeOnlyIosSimulator(ios)).toBe(false);
  });
  for (const off of [undefined, '', '0', 'false']) {
    setMode(off);
    expect(isNativeOnlyIosSimulator(ios)).toBe(false);
  }
});

const bindRuntime = async (device: DeviceInfo) =>
  await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

test('operations that need the runner are refused at admission and left unbound', async () => {
  const { facts, operations } = await bindRuntime(ios);
  for (const refused of ['readTextAtPoint', 'accessibilityAudit', 'prepareAppleRunner'] as const) {
    expect(facts.operations[refused], refused).toMatchObject({
      available: false,
      reason: 'unsupported-device-backend',
      hint: expect.stringContaining(FLAG),
    });
    expect(operations[refused], refused).toBeUndefined();
  }
  for (const served of [
    'home',
    'appSwitcher',
    'keyboardStatus',
    'keyboardDismiss',
    'keyboardEnter',
    'keyboardPress',
    'readAlert',
    'awaitAlert',
    'acceptAlert',
    'dismissAlert',
    'typeText',
    'focusPoint',
    'fillPoint',
    'tapPoint',
    'longPressPoint',
    'querySelector',
    'scrollDirection',
    'gestureViewport',
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performTargetAuthoredDrag',
    'performMultiTouchGesturePlan',

    'openApplication',
    'closeApplication',
    'captureSnapshot',
    'captureSnapshotWithCustomActions',
    'captureScreenshot',
    'findText',
    'readClipboard',
    'writeClipboard',
    'screenRecordingStart',
    'perfFrames',
  ] as const) {
    expect(facts.operations[served], served).toMatchObject({ available: true });
    expect(operations[served], served).toBeTypeOf('function');
  }
});

test('the default mode and a physical iPhone keep the runner operations', async () => {
  const physical = await bindRuntime(iphone);
  expect(physical.facts.operations.tapPoint).toEqual({ available: true });
  setMode(undefined);
  const local = await bindRuntime(ios);
  expect(local.facts.operations.tapPoint).toEqual({ available: true });
  expect(local.operations.tapPoint).toBeTypeOf('function');
});

test('an explicit runner screenshot is refused before capture', async () => {
  const { operations } = await bindRuntime(ios);
  await expect(
    operations.captureScreenshot!({
      outPath: '/tmp/native-only.png',
      options: { captureBackend: 'runner' },
    } as never),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'screenshot-capture-backend-unsupported' },
  });
});

test.for([
  ['a foreground open', { relaunch: false }],
  ['a relaunch', { relaunch: true }],
  ['an open that asks to wait for the runner', { prewarmRunnerBeforeOpen: true }],
  ['an open whose plan holds a tap', { execution: { plannedOperations: ['tapPoint'] } }],
] as const)('%s dispatches without a runner prewarm', async ([_name, overrides]) => {
  const events: string[] = [];
  const { host, prewarmRunnerSession, notifyRunnerAppRelaunched } = simulatorHost({
    events,
    hasLiveRunnerSession: async () => true,
  });
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: simulator,
    signal: new AbortController().signal,
    observation: { awaitObservable: async () => OBSERVABLE },
  });

  const { timing } = await lifecycle.openApplication({ ...openInput(), ...overrides } as never);

  expect(events).toContain('open');
  expect(prewarmRunnerSession).not.toHaveBeenCalled();
  expect(notifyRunnerAppRelaunched).not.toHaveBeenCalled();
  expect(timing).toMatchObject({ runnerDemand: 'none', postOpenObservation: 'observable' });
  expect(timing.runnerPrewarmScheduled).toBeUndefined();
});

test('close terminates the app natively', async () => {
  const events: string[] = [];
  const { host } = simulatorHost({ events });
  await bindAppleApplicationLifecycle({
    host,
    device: simulator,
    signal: new AbortController().signal,
  }).closeApplication({
    appBundleId: 'com.example.app',
    positionals: ['com.example.app'],
    execution: {},
  } as never);
  expect(events).toEqual(['close']);
});

test('a launch URL that may be held reports the unread prompt without asking the runner', async () => {
  const { lifecycle, events } = launchUrlSimulator(async () => ({}), [COMING_UP]);
  const outcome = await lifecycle.openApplication(launchUrlInput());
  expect(outcome).toMatchObject({
    launchConfirmationProbeFailure: 'runner',
    timing: { runnerDemand: 'none' },
  });
  // `release` only stops a speculative runner; no alert leg and no second launch follows the open.
  expect(events).toEqual(['release', `open ${LAUNCH_URL}`, 'observe unobservable']);
});

test('a cold boot warms no runner cache', async () => {
  const warmups = async () => {
    const { host } = coldSimulatorLifecycleHost();
    const keepHot = vi.fn();
    const prewarmRunnerCache = vi.fn(async () => {});
    const observed: PlatformRuntimeHost = {
      ...host,
      appleApplications: { ...host.appleApplications, prewarmRunnerCache },
      deviceReadiness: {
        ...host.deviceReadiness,
        appleAutomation: { ...host.deviceReadiness.appleAutomation, keepHot },
      },
    };
    await bindAppleApplicationLifecycle({
      host: observed,
      device: { ...simulator, booted: false },
      signal: new AbortController().signal,
    }).prepareApplicationOpen({ prewarmRunnerOnColdBoot: true, execution: {} } as never);
    await ensureAppleReady(observed, simulator, new AbortController().signal);
    return { keepHot: keepHot.mock.calls.length, cache: prewarmRunnerCache.mock.calls.length };
  };
  expect(await warmups()).toEqual({ keepHot: 0, cache: 0 });
  setMode(undefined);
  const defaults = await warmups();
  expect(defaults.keepHot).toBeGreaterThan(0);
  expect(defaults.cache).toBe(1);
});

function snapshots(
  source: SimulatorSnapshotSource,
  options: {
    signal?: AbortSignal;
    targets?: ReturnType<typeof targetsResolvedBy>;
    pressCapture?: Parameters<typeof bindAppleSnapshotRuntime>[3];
  } = {},
) {
  const runner = vi.fn(async () => runnerResult());
  const sleep = vi.fn(async (_ms: number, signal?: AbortSignal) => signal?.throwIfAborted());
  const base = bridgePresentingHost();
  const host = {
    ...base,
    clock: { ...base.clock, sleep },
    localInteractors: { resolve: vi.fn(async () => ({ snapshot: runner }) as never) },
  } as PlatformRuntimeHost;
  const route = createAppleSnapshotRoute(host, {
    source,
    targets: options.targets ?? targetsResolvedBy(vi.fn(async () => target)),
  });
  const { captureSnapshot } = bindAppleSnapshotRuntime(
    host,
    { device: ios, signal: options.signal ?? new AbortController().signal, appBackend: 'xctest' },
    route,
    options.pressCapture,
  );
  return { captureSnapshot, runner, sleep };
}

const failing = (kind: 'timeout' | 'unsupported', code: string): SnapshotSourceOutcome => ({
  stage: 'failed',
  failure: { kind, code },
});

test('an ordinary snapshot comes from the bridge', async () => {
  const { captureSnapshot, runner } = snapshots(sourceReturning(bridgeAcquisition()));
  await expect(captureSnapshot(input)).resolves.toMatchObject({
    producer: 'simulator-ax-bridge',
  });
  expect(runner).not.toHaveBeenCalled();
});

test.for([
  ['bridge-request-deadline', failing('timeout', 'bridge-request-deadline'), undefined],
  ['remote-content-boundary', failing('unsupported', 'remote-content-boundary'), true],
  ['foreground-owner-changed', failing('unsupported', 'foreground-owner-changed'), true],
  ['system-surface-presented', surfaceHostPresent, undefined],
] as const)(
  'a bridge refusal (%s) is typed, never reaches the runner, and leaves the bridge in use',
  async ([code, outcome, retriable]) => {
    const acquire = vi
      .fn<SimulatorSnapshotSource['acquire']>()
      .mockResolvedValueOnce(outcome)
      .mockResolvedValue(bridgeAcquisition());
    const { captureSnapshot, runner } = snapshots({ acquire, close: async () => {} });

    const refusal = await captureSnapshot(input).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AppError);
    expect((refusal as AppError).details).toMatchObject({
      reason: 'native_only_simulator_snapshot_refused',
      snapshotRefusal: code,
    });
    expect((refusal as AppError).details?.retriable).toBe(retriable);
    await expect(captureSnapshot(input)).resolves.toMatchObject({
      producer: 'simulator-ax-bridge',
    });
    expect(runner).not.toHaveBeenCalled();
  },
);

test('a snapshot of an app with no process is a retriable refusal', async () => {
  const provider = createLocalAppleToolProvider({
    runCommand: async (_cmd: string, args: string[]) => ({
      stdout: args.includes('spawn')
        ? '7\t0\tUIKitApplication:com.example.other[aa][rb-legacy]'
        : JSON.stringify({
            devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid: ios.id }] },
          }),
      stderr: '',
      exitCode: 0,
    }),
  });
  let refusal: unknown;
  await withAppleToolProvider(provider, async () => {
    refusal = await createSimulatorSnapshotTargetResolver()
      .resolveTarget(ios, 'com.example.app', new AbortController().signal)
      .catch((error: unknown) => error);
  });
  const { captureSnapshot, runner } = snapshots(sourceReturning(bridgeAcquisition()), {
    targets: targetsResolvedBy(async () => {
      throw refusal;
    }),
  });
  await expect(captureSnapshot(input)).rejects.toMatchObject({
    details: { snapshotRefusal: 'app-not-running', retriable: true },
  });
  expect(runner).not.toHaveBeenCalled();
});

test('an observe-only capture is refused before any source runs', async () => {
  const options = { ...input.options, observeOnly: true };
  const source = sourceReturning(bridgeAcquisition());
  const { captureSnapshot, runner } = snapshots(source);
  await expect(captureSnapshot({ options })).rejects.toMatchObject({
    details: { snapshotRefusal: 'observe-only' },
  });
  expect(source.acquire).not.toHaveBeenCalled();
  expect(runner).not.toHaveBeenCalled();
});

test('a snapshot joins a bridge build that is still running', async () => {
  const pending: SnapshotSourceOutcome = {
    stage: 'failed',
    failure: { kind: 'preparing', code: 'bridge-preparation-pending' },
  };
  const acquire = vi
    .fn<SimulatorSnapshotSource['acquire']>()
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce(pending)
    .mockResolvedValue(bridgeAcquisition());
  const { captureSnapshot, runner, sleep } = snapshots({ acquire, close: async () => {} });
  await expect(captureSnapshot(input)).resolves.toMatchObject({
    producer: 'simulator-ax-bridge',
  });
  expect(sleep).toHaveBeenCalledTimes(2);
  expect(runner).not.toHaveBeenCalled();
});

test('cancelling a snapshot ends the preparation wait and never starts a fallback', async () => {
  const controller = new AbortController();
  const cancelled = new Error('cancelled by the caller');
  const acquire = vi.fn<SimulatorSnapshotSource['acquire']>(async () => {
    controller.abort(cancelled);
    return { stage: 'failed', failure: { kind: 'preparing', code: 'bridge-preparation-pending' } };
  });
  const { captureSnapshot, runner } = snapshots(
    { acquire, close: async () => {} },
    { signal: controller.signal },
  );
  await expect(captureSnapshot(input)).rejects.toBe(cancelled);
  expect(acquire).toHaveBeenCalledOnce();
  expect(runner).not.toHaveBeenCalled();
});

test('a failed simctl screenshot reports its own error instead of a runner capture', async () => {
  const failure = new AppError('COMMAND_FAILED', 'simctl io screenshot timed out');
  const captureWithRunner = vi.fn(async () => undefined);
  const capture = async () =>
    await captureSimulatorScreenshotWithFallback(ios, '/tmp/native-only.png', {
      env: process.env,
      skipIosSimulatorBootCheck: false,
      deps: {
        ensureBooted: async () => {},
        withStatusBarHeld: async (_device, run) => await run(),
        normalizeDensity: async () => {},
        isKnownSinglePanel: () => false,
        resolveCaptureTarget: async () => ({}) as never,
        captureWithRetry: async () => {
          throw failure;
        },
        captureWithRunner,
        shouldFallbackToRunner: () => true,
      },
    });
  await expect(capture()).rejects.toBe(failure);
  expect(captureWithRunner).not.toHaveBeenCalled();
  setMode(undefined);
  await expect(capture()).resolves.toMatchObject({ simulatorCaptureSource: 'xctest' });
  expect(captureWithRunner).toHaveBeenCalledOnce();
});

test('legacy iPhone simulator records retain native input', async () => {
  const { facts, operations } = await bindRuntime({ ...ios, appleOs: undefined });
  expect(facts.operations.tapPoint.available).toBe(true);
  expect(operations.tapPoint).toBeTypeOf('function');
});

test('iPad keeps native reads but cannot dispatch input without a proven panel transform', async () => {
  const { facts, operations } = await bindRuntime(ipad);
  expect(operations.captureSnapshot).toBeTypeOf('function');
  for (const key of NATIVE_PHONE_INPUT) {
    expect(facts.operations[key].available).toBe(false);
    expect(operations[key]).toBeUndefined();
  }
});

test('only the first comparison can use the complete launch tree, never the live press', async () => {
  const host = bridgePresentingHost();
  const source = sourceReturning(bridgeAcquisition());
  const route = createAppleSnapshotRoute(host, {
    source,
    targets: targetsResolvedBy(async () => target),
  });
  const signal = new AbortController().signal;
  const live = vi.fn(async () => runnerResult());
  const { captureSnapshot } = bindAppleSnapshotRuntime(
    host,
    { device: ios, signal, appBackend: 'xctest' },
    route,
    live,
  );
  await route.awaitObservable(ios, input.options.appBundleId, signal);
  const press = { ...input, forPress: true } as const;
  const baseline = { ...press, firstScreenBaseline: true } as const;
  await captureSnapshot(baseline);
  expect(live).not.toHaveBeenCalled();
  expect(source.acquire).toHaveBeenCalledTimes(1);
  await captureSnapshot(press);
  await captureSnapshot(baseline);
  expect(live).toHaveBeenCalledTimes(2);
  await route.awaitObservable(ios, input.options.appBundleId, signal);
  await captureSnapshot(press);
  expect(live).toHaveBeenCalledTimes(3);
  await route.shutdown();
});

test.each(['truncated', 'expired', 'replaced', 'different-generation', 'cancelled'] as const)(
  'launch baseline rejects %s evidence',
  async (scenario) => {
    vi.useFakeTimers();
    try {
      const sample = bridgeAcquisition();
      const result = {
        ...sample,
        acquisition: {
          ...sample.acquisition,
          truncated: scenario === 'truncated',
          lineage: {
            ...sample.acquisition.lineage,
            generation: scenario === 'different-generation' ? 'other' : target.generation,
          },
        },
      };
      let current: typeof target = target;
      const route = createAppleSnapshotRoute(bridgePresentingHost(), {
        source: sourceReturning(result),
        targets: targetsResolvedBy(async (_device, _app, signal) => {
          signal.throwIfAborted();
          return current;
        }),
      });
      const ctrl = new AbortController();
      await route.awaitObservable(ios, input.options.appBundleId, ctrl.signal);
      if (scenario === 'expired') vi.advanceTimersByTime(501);
      if (scenario === 'replaced') current = { ...target };
      if (scenario === 'cancelled') ctrl.abort();
      const take = route.takeLaunchBaseline!(ios, input.options.appBundleId, ctrl.signal);
      if (scenario === 'cancelled') await expect(take).rejects.toBe(ctrl.signal.reason);
      else expect(await take).toBeUndefined();
      await route.shutdown();
    } finally {
      vi.useRealTimers();
    }
  },
);

test('native iPhone navigation sends one or two Home presses without consulting the runner', async () => {
  const pressHome = vi.fn(async () => {});
  const makeHelper = foldHelper.createFoldHelper;
  const helper = vi.spyOn(foldHelper, 'createFoldHelper').mockImplementation((device) => ({
    ...makeHelper(device),
    pressHome,
  }));
  try {
    const { operations } = await bindRuntime(ios);
    await operations.home!({});
    await operations.appSwitcher!({});
    expect(pressHome.mock.calls).toEqual([
      [1, expect.any(AbortSignal)],
      [2, expect.any(AbortSignal)],
    ]);
    expect(helper).toHaveBeenCalledWith(ios);
  } finally {
    helper.mockRestore();
  }
});

test('explicit SpringBoard reads pin the system target and refuse presses without native input', async () => {
  const resolve = vi.fn(async () => target);
  const { captureSnapshot, runner } = snapshots(sourceReturning(bridgeAcquisition()), {
    targets: targetsResolvedBy(resolve),
  });
  const options = { surface: 'springboard' as const, appBundleId: 'dev.example' };
  await captureSnapshot({ options });
  expect(resolve).toHaveBeenCalledWith(ios, 'com.apple.springboard', expect.any(AbortSignal));
  await expect(captureSnapshot({ options, forPress: true })).rejects.toMatchObject({
    details: { snapshotRefusal: 'springboard-surface', dispatched: 'no' },
  });
  expect(runner).not.toHaveBeenCalled();
});

test('every admitted iPhone input comes from the native binding', async () => {
  const input = await import('./simulator-input/bind.ts');
  const spy = vi.spyOn(input, 'bindNativeSimulatorInput');
  try {
    const { operations } = await bindRuntime(ios);
    const native = spy.mock.results[0]?.value.operations;
    for (const key of NATIVE_PHONE_INPUT) expect(operations[key], key).toBe(native[key]);
  } finally {
    spy.mockRestore();
  }
});

test('only full SpringBoard press captures reach the native probe and pin the system owner', async () => {
  const pressCapture = vi.fn(async () => runnerResult());
  const { captureSnapshot, runner } = snapshots(sourceReturning(bridgeAcquisition()), {
    pressCapture,
  });
  const execution = { surface: 'springboard' } as const;
  for (const options of [{ raw: true }, { depth: 1 }, { customActions: true }]) {
    await expect(captureSnapshot({ forPress: true, execution, options })).rejects.toMatchObject({
      details: { snapshotRefusal: 'springboard-surface', dispatched: 'no' },
    });
    expect(pressCapture).not.toHaveBeenCalled();
  }
  await captureSnapshot({ forPress: true, execution });
  expect(pressCapture).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      options: { surface: 'springboard', appBundleId: 'com.apple.springboard' },
    }),
    'com.apple.springboard',
    expect.any(AbortSignal),
  );
  expect(runner).not.toHaveBeenCalled();
});

test.for([ios, ipad])(
  'native-only admission removes every unavailable stock binding on $appleOs',
  async (device) => {
    const current = { ...device, osVersion: '27.0' };
    setMode(undefined);
    const stock = (await bindRuntime(current)).facts.operations;
    setMode('1');
    const { facts, operations } = await bindRuntime(current);
    for (const [name, fact] of Object.entries(stock)) {
      if (!fact.available) continue;
      const native = facts.operations[name as keyof typeof stock];
      if (native.available) {
        expect(operations, name).toHaveProperty(name, expect.any(Function));
      } else {
        expect(native, name).toMatchObject({ reason: 'unsupported-device-backend' });
        expect(operations, name).not.toHaveProperty(name);
      }
    }
  },
);

test('only native-only sessions route --actions to the bridge', async () => {
  const request = { options: { ...input.options, customActions: true } };
  const source = sourceReturning(bridgeAcquisition(true));
  const native = snapshots(source);
  await native.captureSnapshot(request);
  expect(source.acquire).toHaveBeenCalledWith(
    expect.objectContaining({ hint: expect.objectContaining({ customActions: true }) }),
  );
  expect(native.runner).not.toHaveBeenCalled();
  setMode(undefined);
  const stock = snapshots(source);
  await stock.captureSnapshot(request);
  expect(stock.runner).toHaveBeenCalledOnce();
  expect(source.acquire).toHaveBeenCalledOnce();
});
