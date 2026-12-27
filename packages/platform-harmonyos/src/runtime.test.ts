import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { providerRuntimeOwner, runtimeSubjectFact } from '@agent-device/contracts/platform-runtime';
import { expect, test, vi } from 'vitest';
import {
  answerHarmonyShell,
  createHarmonyHostStub,
  createHarmonyHdcRunnerStub,
  createHarmonyToolboxWith,
} from './toolbox.fixtures.ts';
import type { DeviceBinding } from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createHarmonyPlatformRuntime } from './runtime.ts';

const device: DeviceInfo = {
  platform: 'harmonyos',
  id: 'harmony-fact',
  name: 'HarmonyOS',
  kind: 'device',
  target: 'mobile',
  booted: true,
};
const appStateUnavailable = {
  available: false,
  reason: 'unsupported-device-kind',
  hint: 'HarmonyOS appstate is supported only for HarmonyOS emulators and devices.',
} as const;

test.each([
  ['device', device],
  ['emulator', { ...device, kind: 'emulator' as const }],
])('classifies the HarmonyOS %s runtime denominator', async (_name, runtimeDevice) => {
  // The family's HDC route answers `bm dump -a` with one bundle and the mission list with a
  // foreground ability, which is what the listApps and appState cells read.
  const hdc = createHarmonyHdcRunnerStub();
  answerHarmonyShell(hdc, (words) =>
    words.includes('bm')
      ? 'com.example.application\n'
      : 'Mission ID #76  mission name #[#com.example.harmony:entry:MainAbility]\nstate #FOREGROUND',
  );
  const host = {
    processTransports: { resolve: async () => ({ mode: 'local' as const }) },
    localInteractors: { resolve: async () => ({}) },
  } as unknown as PlatformRuntimeHost;
  const binding = await createHarmonyPlatformRuntime(
    host,
    createHarmonyToolboxWith(createHarmonyHostStub().toolbox, { hdc }),
  ).bind({
    device: runtimeDevice,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  const { facts } = binding;
  const recordingAvailable = runtimeDevice.kind === 'device';
  expect(facts.device.providerMode).toBe('local');
  expect(facts.operations.networkDump).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(facts.operations.appLogInspect).toEqual({ available: true });
  expect(facts.operations.screenRecordingStart.available).toBe(recordingAvailable);
  expect(facts.operations.screenRecordingReattach.available).toBe(recordingAvailable);
  expect(facts.operations.screenRecordingCleanup.available).toBe(recordingAvailable);
  expect(facts.operations.appState).toEqual({ available: true });
  expect(facts.operations.ensureReady).toEqual({ available: true });
  expect(facts.operations.bootTarget).toMatchObject({ available: false });
  expect(facts.operations.bootTargetHeadless).toMatchObject({ available: false });
  expect(facts.operations.listApps).toEqual({ available: true });
  expect(facts.operations.captureSnapshot).toEqual({ available: true });
  expect(facts.operations.captureSnapshotWithCustomActions.available).toBe(false);
  expect(facts.operations.captureSnapshotWithoutActiveApp).toEqual({ available: true });
  expect(facts.operations.setViewport).toMatchObject({ available: false });
  expect(binding.operations.setViewport).toBeUndefined();
  expect(facts.operations.captureScreenshot).toEqual({ available: true });
  expect(binding.operations.captureScreenshot).toBeTypeOf('function');
  // HarmonyOS has no point-read tool: `get` answers from the captured tree, which is what the
  // legacy dispatch already did once its Apple-runner fall-through failed.
  expect(facts.operations.readTextAtPoint).toMatchObject({ available: false });
  expect(binding.operations.readTextAtPoint).toBeUndefined();
  // R40/R41: hdc drives touch and text on both real kinds this table enumerates.
  expect(facts.operations.focusPoint).toEqual({ available: true });
  expect(facts.operations.typeText).toEqual({ available: true });
  expect(binding.operations.focusPoint).toBeTypeOf('function');
  expect(binding.operations.typeText).toBeTypeOf('function');
  // back/home/keyboard dismiss+enter share focus's hdc-driven gate on both real kinds.
  for (const operation of [
    'back',
    'home',
    // App switcher rides the same HDC key input as home on both HarmonyOS target kinds.
    'appSwitcher',
    'keyboardDismiss',
    'keyboardEnter',
  ] as const) {
    expect(facts.operations[operation]).toEqual({ available: true });
    expect(binding.operations[operation]).toBeTypeOf('function');
  }
  // The Action Button is iPhone/iPad hardware with no HarmonyOS control behind it, so it refuses
  // even on the kinds the hdc-driven navigation gate admits.
  expect(facts.operations.actionButton).toMatchObject({ available: false });
  expect(binding.operations.actionButton).toBeUndefined();
  expect(facts.operations.setFoldPose).toMatchObject({ available: false });
  expect(binding.operations.setFoldPose).toBeUndefined();
  expect(facts.operations.sendTelephonyEvent).toMatchObject({ available: false });
  expect(binding.operations.sendTelephonyEvent).toBeUndefined();
  // Public orientation and TV-remote operations remain unavailable unconditionally.
  expect(facts.operations.setOrientation).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(facts.operations.unlockOrientation).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(facts.operations.tvRemote).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(binding.operations.setOrientation).toBeUndefined();
  expect(binding.operations.unlockOrientation).toBeUndefined();
  expect(binding.operations.tvRemote).toBeUndefined();
  // Android's live IME status read has no HarmonyOS counterpart.
  expect(facts.operations.keyboardStatus).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: 'keyboard status/get is not available through the public HarmonyOS HDC API; use keyboard dismiss or enter',
  });
  expect(binding.operations.keyboardStatus).toBeUndefined();
  // HarmonyOS exposes no clipboard, trigger-event, or alert automation operation.
  for (const operation of [
    'readClipboard',
    'writeClipboard',
    'triggerAppEvent',
    'readAlert',
    'awaitAlert',
    'acceptAlert',
    'dismissAlert',
  ] as const) {
    expect(facts.operations[operation]).toEqual({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
    expect(binding.operations[operation]).toBeUndefined();
  }
  expect(runtimeSubjectFact(facts.operations.setSetting, 'clear-app-state').available).toBe(true);
  expect(runtimeSubjectFact(facts.operations.setSetting, 'keep-awake').available).toBe(false);
  expect(runtimeSubjectFact(facts.operations.setSetting, 'wifi').available).toBe(false);
  expect(binding.operations.setSetting).toBeTypeOf('function');
  await expect(binding.operations.ensureReady?.({})).resolves.toMatchObject({ booted: true });
  await expect(
    binding.operations.listApps?.({ device: runtimeDevice, filter: 'all' }),
  ).resolves.toEqual([{ id: 'com.example.application', name: 'application' }]);
  expect(hdc.calls.map((call) => [call.target, call.args, call.options.timeoutMs])).toEqual([
    ['harmony-fact', ['bm', 'dump', '-a'], 15_000],
  ]);
  await expect(binding.operations.appState?.()).resolves.toEqual({
    package: 'com.example.harmony',
    activity: 'MainAbility',
  });
});

test('rejects the non-discovered HarmonyOS simulator cell for appstate', async () => {
  const runtimeDevice = { ...device, kind: 'simulator' as const };
  const host = {
    processTransports: { resolve: async () => ({ mode: 'local' as const }) },
    localInteractors: { resolve: async () => ({}) },
  } as unknown as PlatformRuntimeHost;
  const binding = await createHarmonyPlatformRuntime(host, createHarmonyHostStub().toolbox).bind({
    device: runtimeDevice,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  expect(binding.facts.operations.appState).toEqual(appStateUnavailable);
  expect(binding.facts.operations.setViewport).toMatchObject({ available: false });
  expect(binding.operations.appState).toBeUndefined();
  // The synthetic simulator cell has no device behind it, so the hdc-driven navigation/keyboard
  // gate refuses the same way focus/type does; orientation, tv-remote, and keyboard status stay
  // unavailable regardless of kind.
  for (const operation of [
    'back',
    'home',
    'setOrientation',
    'tvRemote',
    'keyboardStatus',
    'keyboardDismiss',
    'keyboardEnter',
    'readClipboard',
    'writeClipboard',
    'appSwitcher',
    'triggerAppEvent',
    'setSetting',
    'readAlert',
    'awaitAlert',
    'acceptAlert',
    'dismissAlert',
  ] as const) {
    expect(binding.facts.operations[operation].available).toBe(false);
    expect(binding.operations[operation]).toBeUndefined();
  }
});

type LegacyLifecycleCell = Readonly<{
  openTarget: boolean;
  prepareAppleRunner: boolean;
  closeTarget: boolean;
  runtimeHints: boolean;
  portReverse: boolean;
}>;

test.each([
  {
    name: 'HarmonyOS emulator',
    device: { ...device, id: 'harmony-emulator', kind: 'emulator' as const },
    legacy: {
      openTarget: true,
      prepareAppleRunner: false,
      closeTarget: true,
      runtimeHints: false,
      portReverse: false,
    },
  },
  {
    name: 'HarmonyOS device',
    device,
    // Legacy HDC open/close dispatch supports HarmonyOS emulator/device; runtime hints and
    // Apple runner preparation had no HarmonyOS implementation.
    legacy: {
      openTarget: true,
      prepareAppleRunner: false,
      closeTarget: true,
      runtimeHints: false,
      portReverse: false,
    },
  },
  {
    name: 'synthetic HarmonyOS simulator',
    device: { ...device, id: 'harmony-simulator', kind: 'simulator' as const },
    legacy: {
      openTarget: false,
      prepareAppleRunner: false,
      closeTarget: false,
      runtimeHints: false,
      portReverse: false,
    },
  },
] satisfies ReadonlyArray<
  Readonly<{ name: string; device: DeviceInfo; legacy: LegacyLifecycleCell }>
>)(
  'classifies the $name lifecycle denominator against the legacy dispatch cell',
  async ({ device: runtimeDevice, legacy }) => {
    const host = {
      processTransports: { resolve: async () => ({ mode: 'local' as const }) },
      localInteractors: { resolve: async () => ({}) },
    } as unknown as PlatformRuntimeHost;
    const binding = await createHarmonyPlatformRuntime(host, createHarmonyHostStub().toolbox).bind({
      device: runtimeDevice,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    const { facts } = binding;
    expect(facts.device.providerMode).toBe('local');
    expect(facts.operations.networkDump).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
    expect(facts.operations.appLogInspect).toEqual({ available: true });
    for (const operation of [
      'screenRecordingStart',
      'screenRecordingReattach',
      'screenRecordingCleanup',
    ] as const) {
      expect(facts.operations[operation].available).toBe(runtimeDevice.kind === 'device');
    }
    expect(facts.operations.ensureReady).toMatchObject({ available: true });
    expect(facts.operations.bootTarget).toMatchObject({ available: false });
    expect(facts.operations.bootTargetHeadless).toMatchObject({ available: false });
    expect(facts.operations.readTextAtPoint.available).toBe(false);
    expect(facts.operations.captureSnapshot.available).toBe(
      runtimeDevice.kind === 'emulator' || runtimeDevice.kind === 'device',
    );
    expect(binding.operations.captureSnapshot).toBeTypeOf(
      runtimeDevice.kind === 'simulator' ? 'undefined' : 'function',
    );
    expectLegacyLifecycleCell(binding, legacy);
  },
);

function expectLegacyLifecycleCell(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  legacy: LegacyLifecycleCell,
): void {
  const operations = [
    ['openTarget', ['resolveOpenTarget', 'prepareApplicationOpen', 'openApplication']],
    ['prepareAppleRunner', ['prepareAppleRunner']],
    ['closeTarget', ['closeApplication', 'finalizeApplicationClose']],
    ['runtimeHints', ['applyRuntimeHints', 'clearRuntimeHints']],
    ['portReverse', ['configureProviderPortReverse']],
  ] as const;
  for (const [facet, names] of operations) {
    for (const name of names) {
      expect(binding.facts.operations[name].available).toBe(legacy[facet]);
      if (legacy[facet]) expect(binding.operations[name]).toBeTypeOf('function');
      else expect(binding.operations[name]).toBeUndefined();
    }
  }
}

// HDC synthesizes one contact, so HarmonyOS admits the one-contact tiers on the same kind cell as
// focus/type and refuses the two tiers it cannot reproduce.
test.each([
  ['device', device],
  ['emulator', { ...device, kind: 'emulator' as const }],
])('declares the HarmonyOS %s gesture and scroll cells', async (_name, runtimeDevice) => {
  const facts = await createHarmonyPlatformRuntime(
    gestureHost(),
    createHarmonyHostStub().toolbox,
  ).inspectFacts(runtimeDevice);
  expect(facts.operations.performGesturePlan).toEqual({ available: true });
  expect(facts.operations.performDirectionalFlingPlan).toEqual({ available: true });
  expect(facts.operations.gestureViewport).toEqual({ available: true });
  expect(facts.operations.scrollDirection).toEqual({ available: true });
  // The retired admission refused two-contact synthesis on every platform that is neither
  // Android nor Apple, with no hint — that is this cell, verbatim.
  expect(facts.operations.performMultiTouchGesturePlan).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(facts.operations.performTargetAuthoredDrag).toMatchObject({
    available: false,
    hint: expect.stringContaining('source hold, timed movement, and destination hold'),
  });
});

test('binds the HarmonyOS gesture tiers it admitted and omits the rest', async () => {
  const binding = await createHarmonyPlatformRuntime(
    gestureHost(),
    createHarmonyHostStub().toolbox,
  ).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  expect(binding.operations.performGesturePlan).toBeTypeOf('function');
  expect(binding.operations.gestureViewport).toBeTypeOf('function');
  expect(binding.operations.scrollDirection).toBeTypeOf('function');
  expect(binding.operations.performMultiTouchGesturePlan).toBeUndefined();
  expect(binding.operations.performTargetAuthoredDrag).toBeUndefined();
});

function gestureHost(): PlatformRuntimeHost {
  return {
    processTransports: { resolve: async () => ({ mode: 'local' as const }) },
    localInteractors: { resolve: async () => ({}) },
  } as unknown as PlatformRuntimeHost;
}

function openInputFixture(overrides: Partial<OpenApplicationInput> = {}): OpenApplicationInput {
  return {
    positionals: ['com.example.harmony'],
    appBundleId: 'com.example.harmony',
    surface: 'app',
    hasExistingSession: false,
    relaunch: false,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/tmp/agent-device-runtime-foreground',
    runtimeHints: { values: {}, apply: async () => {} },
    execution: {},
    ...overrides,
  };
}

test('openApplication refuses a launch arg that is not a plain word before any app operation', async () => {
  const hdc = createHarmonyHdcRunnerStub();
  const interactor = { open: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
  const binding = await createHarmonyPlatformRuntime(
    {
      processTransports: { resolve: async () => ({ mode: 'local' as const }) },
      localInteractors: { resolve: async () => interactor },
    } as unknown as PlatformRuntimeHost,
    createHarmonyToolboxWith(createHarmonyHostStub().toolbox, { hdc }),
  ).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  const openApplication = binding.operations.openApplication;
  if (!openApplication) throw new Error('openApplication was not admitted for this binding');

  for (const launchArg of [String.raw`$(id)"q"\c`, 'hello world', 'a;b', '']) {
    await expect(
      openApplication(
        openInputFixture({
          relaunch: true,
          target: 'com.example.harmony',
          execution: { launchArgs: ['--ps', launchArg] },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'launch-arg-not-a-plain-word', launchArg, dispatched: 'no' },
    });
  }
  expect(hdc.calls).toEqual([]);
  expect(interactor.open).not.toHaveBeenCalled();
  expect(interactor.close).not.toHaveBeenCalled();
});

test('openApplication verifies the launched bundle in the foreground after the direct dispatch', async () => {
  const hdc = createHarmonyHdcRunnerStub();
  answerHarmonyShell(
    hdc,
    () =>
      'Mission ID #76\n\tstate #FOREGROUND\n\tmission name #[#com.example.harmony:entry:MainAbility]',
  );
  const interactor = { open: vi.fn(async () => undefined) };
  const binding = await createHarmonyPlatformRuntime(
    {
      processTransports: { resolve: async () => ({ mode: 'local' as const }) },
      localInteractors: { resolve: async () => interactor },
    } as unknown as PlatformRuntimeHost,
    createHarmonyToolboxWith(createHarmonyHostStub().toolbox, { hdc }),
  ).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  const openApplication = binding.operations.openApplication;
  if (!openApplication) throw new Error('openApplication was not admitted for this binding');
  const outcome = await openApplication(openInputFixture());

  expect(interactor.open).toHaveBeenCalledOnce();
  // A confirmed foreground reads as an ordinary open: no verification fact rides the outcome.
  const foregroundReads = hdc.calls.filter(
    ({ args }) => args.includes('dump') && args.includes('-l'),
  );
  expect(foregroundReads.length).toBeGreaterThanOrEqual(1);
  expect(outcome.timing.foregroundVerification).toBeUndefined();
});

test('openApplication reports, without failing, a launch that never surfaces', async () => {
  vi.useFakeTimers();
  const hdc = createHarmonyHdcRunnerStub();
  answerHarmonyShell(
    hdc,
    () =>
      'Mission ID #76\n\tstate #FOREGROUND\n\tmission name #[#com.ohos.launcher:entry:EntryAbility]',
  );
  const interactor = { open: vi.fn(async () => undefined) };
  const binding = await createHarmonyPlatformRuntime(
    {
      processTransports: { resolve: async () => ({ mode: 'local' as const }) },
      localInteractors: { resolve: async () => interactor },
    } as unknown as PlatformRuntimeHost,
    createHarmonyToolboxWith(createHarmonyHostStub().toolbox, { hdc }),
  ).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  const openApplication = binding.operations.openApplication;
  if (!openApplication) throw new Error('openApplication was not admitted for this binding');
  const pending = openApplication(openInputFixture());
  await vi.advanceTimersByTimeAsync(6_000);

  await expect(pending).resolves.toMatchObject({
    timing: {
      foregroundVerification: { state: 'other-foreground', foregroundPackage: 'com.ohos.launcher' },
    },
  });
  vi.useRealTimers();
});

test('a provider that owns the runtime owns its facts, bindings and app logs', async () => {
  const owner = providerRuntimeOwner('cloud', 'lease-1');
  const leased = { ...device, kind: 'emulator' as const };
  const runtime = createHarmonyPlatformRuntime(
    {
      processTransports: { resolve: async () => ({ mode: 'local' as const }) },
      localInteractors: { resolve: async () => ({}) },
    } as unknown as PlatformRuntimeHost,
    createHarmonyHostStub().toolbox,
    owner,
    ({ id }) => id === leased.id,
  );
  expect(runtime.ownsDevice({ ...leased, id: 'local-phone' })).toBe(false);
  const binding = await runtime.bind({
    device: leased,
    intent: { kind: 'exact-owner', owner, fence: { token: 'lease', generation: 1 } },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  expect(binding.owner).toEqual(owner);
  expect(binding.facts.device.providerMode).toBe('provider-runtime');
});
