import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildGesturePlan } from '@agent-device/gestures/gesture-plan';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import type { SnapshotSourceOutcome } from '@agent-device/capture-kit/snapshot-source-channel';
import { foregroundOwnerUnprovenError } from '@agent-device/contracts/snapshot-runtime';
import { runtimeSubjectFact } from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { bindTestCommandHost } from '@agent-device/test-kit';
import { captureSimulatorScreenshotWithFallback } from './core/screenshot.ts';
import { setAppleRunnerHostEnvironment } from './core/runner-owner-state.ts';
import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import {
  COMING_UP,
  LAUNCH_URL,
  launchUrlInput,
  launchUrlSimulator,
  OBSERVABLE,
  openInput,
  simulator,
  simulatorHost,
  tvOsSimulator,
} from './lifecycle.fixtures.ts';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import { bindAppleSnapshotRuntime } from './runtime-snapshot.ts';
import { createApplePlatformRuntime } from './runtime.ts';
import { isNativeOnlyIosSimulator } from './simulator-native-only.ts';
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

const bindRuntime = async (
  device: DeviceInfo,
  runtime = createApplePlatformRuntime(platformRuntimeHostFixture()),
) =>
  await runtime.bind({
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
  for (const refused of [
    'querySelector',
    'readTextAtPoint',
    'home',
    'writeClipboard',
    'accessibilityAudit',
    'prepareAppleRunner',
    'captureSnapshotWithCustomActions',
  ] as const) {
    expect(facts.operations[refused], refused).toMatchObject({
      available: false,
      reason: 'unsupported-device-backend',
      hint: expect.stringContaining(FLAG),
    });
    expect(operations[refused], refused).toBeUndefined();
  }
  for (const served of [
    'tapPoint',
    'readTouchReceiver',
    'typeText',
    'fillPoint',
    'focusPoint',
    'keyboardPress',
    'keyboardDismiss',
    'keyboardEnter',
    'keyboardStatus',
    'back',
    'readAlert',
    'awaitAlert',
    'acceptAlert',
    'dismissAlert',
    'scrollDirection',
    'gestureViewport',
    'performMultiTouchGesturePlan',
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performTargetAuthoredDrag',
    'openApplication',
    'closeApplication',
    'captureSnapshot',
    'captureScreenshot',
    'findText',
    'readClipboard',
    'screenRecordingStart',
    'perfFrames',
  ] as const) {
    expect(facts.operations[served], served).toMatchObject({ available: true });
    expect(operations[served], served).toBeTypeOf('function');
  }
});

test('native gesture admission allows in-app presets and refuses system gestures', async () => {
  const { facts } = await bindRuntime(ios);
  const plan = facts.operations.performGesturePlan;
  for (const preset of ['left', 'right'])
    expect(runtimeSubjectFact(plan, preset).available).toBe(true);
  for (const preset of [
    'left-edge',
    'right-edge',
    'split-view-left',
    'split-view-right',
    'split-view-exit',
  ]) {
    expect(runtimeSubjectFact(plan, preset)).toMatchObject({
      available: false,
      reason: 'unsupported-device-backend',
      hint: expect.stringContaining(FLAG),
    });
  }
});

test('every native gesture tier checks the session app before sending', async ({
  onTestFinished,
}) => {
  const capture = vi
    .spyOn(await import('./snapshot-foreground-owner.ts'), 'captureForegroundOwner')
    .mockImplementation(async () => {
      throw foregroundOwnerUnprovenError('foreground-owner-changed');
    });
  const send = vi
    .spyOn(await import('./simulator-input/contact.ts'), 'sendSimulatorContact')
    .mockResolvedValue(undefined);
  onTestFinished(() => {
    capture.mockRestore();
    send.mockRestore();
  });
  const { operations } = await bindRuntime(ios);
  const refusal = { details: { reason: 'simulator_gesture_unproven', dispatched: 'no' } };
  await expect(operations.gestureViewport!({})).rejects.toMatchObject(refusal);
  expect(capture).not.toHaveBeenCalled();
  const changed = {
    code: 'COMMAND_FAILED',
    details: { proofFailure: 'foreground-owner-changed', dispatched: 'no' },
  };
  await expect(operations.gestureViewport!(input)).rejects.toMatchObject(changed);
  const viewport = { x: 0, y: 0, width: 390, height: 844 };
  const plan = buildGesturePlan(
    { intent: 'pan', origin: { x: 120, y: 300 }, delta: { x: 0, y: -100 }, durationMs: 300 },
    viewport,
    'ios',
  );
  for (const key of [
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performMultiTouchGesturePlan',
    'performTargetAuthoredDrag',
  ] as const) {
    await expect(operations[key]!({ plan }), key).rejects.toMatchObject(refusal);
    await expect(operations[key]!({ ...input, plan }), key).rejects.toMatchObject(changed);
  }
  expect(capture).toHaveBeenCalledTimes(5);
  for (const [, device, request] of capture.mock.calls) {
    expect(device).toBe(ios);
    expect(request.options).toEqual({ ...input.options, raw: true });
  }
  expect(send).not.toHaveBeenCalled();
});

test('iPad stays read-only even when the iPhone can press', async () => {
  const { operations, facts } = await bindRuntime(ipad);
  for (const key of [
    'tapPoint',
    'readTouchReceiver',
    'typeText',
    'fillPoint',
    'focusPoint',
    'keyboardPress',
    'keyboardDismiss',
    'keyboardEnter',
    'keyboardStatus',
    'back',
    'readAlert',
    'awaitAlert',
    'acceptAlert',
    'dismissAlert',
    'scrollDirection',
    'gestureViewport',
    'performMultiTouchGesturePlan',
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performTargetAuthoredDrag',
  ] as const) {
    expect(facts.operations[key]).toMatchObject({ available: false });
    expect(operations[key]).toBeUndefined();
  }
});

test('the default mode and a physical iPhone keep the runner operations', async () => {
  const physical = await bindRuntime(iphone);
  expect(physical.facts.operations.tapPoint).toEqual({ available: true });
  setMode(undefined);
  const local = await bindRuntime(ios);
  expect(runtimeSubjectFact(local.facts.operations.performGesturePlan, 'left-edge').available).toBe(
    true,
  );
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
  const { host, prewarmRunnerSession, notifyRunnerAppRelaunched } = simulatorHost({ events });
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

test('a launch URL that may be held reports the unread prompt without asking the runner', async () => {
  const { lifecycle, events } = launchUrlSimulator(async () => ({}), [COMING_UP]);
  const outcome = await lifecycle.openApplication(launchUrlInput());
  expect(outcome).toMatchObject({
    launchConfirmationProbeFailure: 'unsupported',
    timing: { runnerDemand: 'none' },
  });
  // `release` only stops a speculative runner; no alert leg and no second launch follows the open.
  expect(events).toEqual(['release', `open ${LAUNCH_URL}`, 'observe unobservable']);
});

function snapshots(
  source: SimulatorSnapshotSource,
  options: { signal?: AbortSignal; targets?: ReturnType<typeof targetsResolvedBy> } = {},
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
  );
  return { captureSnapshot, runner, sleep };
}

const failing = (
  kind: 'timeout' | 'unsupported' | 'stale-target',
  code: string,
): SnapshotSourceOutcome => ({
  stage: 'failed',
  failure: { kind, code },
});

test('a missing bridge route cannot send a native-only read to the runner', async () => {
  const host = bridgePresentingHost();
  const resolve = vi.fn(host.localInteractors.resolve);
  const { captureSnapshot } = bindAppleSnapshotRuntime(
    { ...host, localInteractors: { ...host.localInteractors, resolve } },
    { device: ios, signal: new AbortController().signal, appBackend: 'xctest' },
  );
  await expect(captureSnapshot(input)).rejects.toMatchObject({
    details: {
      reason: 'native_only_simulator_snapshot_refused',
      snapshotRefusal: 'no-bridge-route',
    },
  });
  expect(resolve).not.toHaveBeenCalled();
});

test.for([
  ['bridge-request-deadline', failing('timeout', 'bridge-request-deadline'), true],
  ['automation-mode-unavailable', failing('unsupported', 'automation-mode-unavailable'), true],
  ['target-process-changed', failing('stale-target', 'target-process-changed'), true],
  ['remote-content-boundary', failing('unsupported', 'remote-content-boundary'), undefined],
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

test.for([
  ['observe-only', { ...input.options, observeOnly: true }],
  ['springboard-surface', { surface: 'springboard' }],
] as const)('a %s capture is refused before any source runs', async ([code, options]) => {
  const source = sourceReturning(bridgeAcquisition());
  const { captureSnapshot, runner } = snapshots(source);
  await expect(captureSnapshot({ options } as never)).rejects.toMatchObject({
    details: { snapshotRefusal: code },
  });
  expect(source.acquire).not.toHaveBeenCalled();
  expect(runner).not.toHaveBeenCalled();
});

test('a scoped provider can serve a snapshot while the local bridge is preparing', async () => {
  const provider = { hasLiveSession: () => true, runCommand: async () => ({}) };
  const acquire = vi
    .fn<SimulatorSnapshotSource['acquire']>()
    .mockResolvedValueOnce({
      stage: 'failed',
      failure: { kind: 'preparing', code: 'bridge-preparation-pending' },
    })
    .mockResolvedValue(bridgeAcquisition());
  const source = { acquire, close: async () => {} };
  await withAppleRunnerProvider(provider, { deviceId: ios.id }, async () => {
    const { captureSnapshot, runner, sleep } = snapshots(source);
    await captureSnapshot(input);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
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

test('only the first comparison can use the complete launch tree, never the live press', async () => {
  const host = bridgePresentingHost();
  const source = sourceReturning(bridgeAcquisition());
  const route = createAppleSnapshotRoute(host, {
    source,
    targets: targetsResolvedBy(async () => target),
  });
  const signal = new AbortController().signal;

  const { captureSnapshot } = bindAppleSnapshotRuntime(
    host,
    { device: ios, signal, appBackend: 'xctest' },
    route,
  );
  await route.awaitObservable(ios, input.options.appBundleId, signal);
  const press = { options: { ...input.options, interactiveOnly: true } };
  const baseline = { ...press, firstScreenBaseline: true } as const;
  await captureSnapshot(baseline);

  expect(source.acquire).toHaveBeenCalledTimes(1);
  await captureSnapshot(press);
  await captureSnapshot(baseline);
  expect(source.acquire).toHaveBeenCalledTimes(3);
  await route.awaitObservable(ios, input.options.appBundleId, signal);
  await captureSnapshot(press);
  expect(source.acquire).toHaveBeenCalledTimes(5);
  await route.shutdown();
});

test('an unpresentable launch sample falls through to a fresh capture', async () => {
  const host = bridgePresentingHost();
  const source = sourceReturning(bridgeAcquisition());
  const route = createAppleSnapshotRoute(host, {
    source,
    targets: targetsResolvedBy(async () => target),
  });
  const signal = new AbortController().signal;
  const { captureSnapshot } = bindAppleSnapshotRuntime(
    host,
    { device: ios, signal, appBackend: 'xctest' },
    route,
  );
  await route.awaitObservable(ios, input.options.appBundleId, signal);
  vi.mocked(host.snapshot.presentIosAcquisition).mockRejectedValueOnce(new Error('invalid sample'));
  await captureSnapshot({
    firstScreenBaseline: true,
    options: { ...input.options, interactiveOnly: true },
  });
  expect(source.acquire).toHaveBeenCalledTimes(2);
  expect(host.snapshot.presentIosAcquisition).toHaveBeenCalledTimes(2);
  await route.shutdown();
});

test.each([true, false])(
  'capture uses the live route when the sample cannot serve the request (interactive %s)',
  async (interactiveOnly) => {
    const host = bridgePresentingHost();
    const source = sourceReturning(bridgeAcquisition());
    let pending = false;
    const resolveTarget = vi.fn(async () => {
      if (pending) {
        pending = false;
        throw new Error('simulator-target-discovery-pending');
      }
      return target;
    });
    const route = createAppleSnapshotRoute(host, {
      source,
      targets: targetsResolvedBy(resolveTarget),
    });
    const signal = new AbortController().signal;
    const { captureSnapshot } = bindAppleSnapshotRuntime(
      host,
      { device: ios, signal, appBackend: 'xctest' },
      route,
    );
    await route.awaitObservable(ios, input.options.appBundleId, signal);
    pending = interactiveOnly;
    await captureSnapshot({
      firstScreenBaseline: true,
      options: { ...input.options, interactiveOnly },
    });
    expect(source.acquire).toHaveBeenCalledTimes(2);
    expect(resolveTarget).toHaveBeenCalledTimes(interactiveOnly ? 3 : 2);
    await route.shutdown();
  },
);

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

test('the bound native runtime prepares both helpers before launch without sending input', async () => {
  const events: string[] = [];
  const { host, prewarmRunnerSession } = simulatorHost({ events });
  const contact = await import('./simulator-input/contact.ts');
  const route = await import('./snapshot-route.ts');
  const display = await import('./simulator-display/runtime.ts');
  const snapshots = createAppleSnapshotRoute(host);
  const screen = display.createSimulatorDisplayRuntime();
  vi.spyOn(display, 'createSimulatorDisplayRuntime').mockReturnValueOnce({
    ...screen,
    prewarm: vi.fn(),
  });
  vi.spyOn(route, 'createAppleSnapshotRoute').mockReturnValueOnce({
    ...snapshots,
    prepareNativeReader: async () => {
      events.push('reader');
    },
    awaitObservable: async () => OBSERVABLE,
  });
  const sender = vi.spyOn(contact, 'prewarmSimulatorInput').mockImplementation(async () => {
    events.push('sender');
  });
  const send = vi
    .spyOn(contact, 'sendSimulatorContact')
    .mockRejectedValue(new Error('unexpected input'));
  const runtime = createApplePlatformRuntime(host);
  try {
    await using binding = await bindRuntime(ios, runtime);
    await binding.operations.openApplication!(openInput());
    expect(events).toContain('open');
    const beforeLaunch = events.slice(0, events.indexOf('open'));
    expect(beforeLaunch).toContain('reader');
    expect(beforeLaunch).toContain('sender');
    expect(sender).toHaveBeenCalledExactlyOnceWith(target.simulator, expect.any(AbortSignal));
    expect(send).not.toHaveBeenCalled();
    expect(prewarmRunnerSession).not.toHaveBeenCalled();
  } finally {
    await runtime.shutdown?.();
    vi.restoreAllMocks();
  }
});
