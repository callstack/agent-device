import { expect, test, vi } from 'vitest';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import {
  HARDWARE_BUTTON_NAMES,
  parseHardwareButtonPositionals,
} from '@agent-device/contracts/device';
import type { AndroidClipboardShellSupport } from '@agent-device/contracts/android-clipboard-support';
import { runtimeSubjectFact, type DeviceBinding } from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createAndroidPlatformRuntime } from './runtime.ts';
import { ANDROID_SETTINGS } from './settings.ts';
import type { AndroidAdbExecutorOptions, AndroidAdbInvocation } from './adb-transport.ts';
import { bindAndroidAdbHostStub } from './adb-host.fixtures.ts';
import {
  ANDROID_EMULATOR,
  UNKNOWN_KIND_DEVICE,
  androidNavigationHost,
  androidRuntimeHost,
  bindOrdinary,
} from './runtime.fixtures.ts';

const appStateUnavailable = {
  available: false,
  reason: 'unsupported-device-kind',
  hint: 'Android appstate is supported only for Android emulators and devices.',
} as const;

test.each([
  ['emulator', ANDROID_EMULATOR],
  ['device', { ...ANDROID_EMULATOR, kind: 'device' as const }],
  ['unknown', UNKNOWN_KIND_DEVICE],
])('classifies the Android %s runtime denominator', async (_name, runtimeDevice) => {
  const deviceCall = vi.fn(
    async (_serial: string, args: string[], _options?: AndroidAdbExecutorOptions) => {
      if (args.includes('query-activities')) {
        return { stdout: 'com.example.app/.MainActivity\n', stderr: '', exitCode: 0 };
      }
      if (args.includes('dumpsys')) {
        return {
          stdout: 'mCurrentFocus=Window{1 u0 com.example.app/.MainActivity}',
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  );
  const execAdb = async (invocation: AndroidAdbInvocation, options?: AndroidAdbExecutorOptions) =>
    await deviceCall(deviceSerial(invocation), [...invocation.command], options);
  bindAndroidAdbHostStub({ execAdb, spawnAdb: execAdb as never });
  const host = androidRuntimeHost({
    commands: {
      which: async () => 'tool',
      run: async () => ({ stdout: '1', stderr: '', exitCode: 0 }),
    },
    toolchains: { prepare: async () => {} },
    clock: { now: () => 1, sleep: async () => {} },
    deviceReadiness: {
      applePhysical: { ensureConnected: async () => {} },
      appleAutomation: {
        keepHot: () => {},
        markBooted: () => {},
        wasRecentlyObservedBooted: async () => false,
      },
      androidEmulator: {
        discover: async () => [],
        launch: async () => 1,
        terminate: async () => {},
      },
    },
  });
  const binding = await bindOrdinary(createAndroidPlatformRuntime(host), runtimeDevice);
  const { facts } = binding;
  expect(facts.device.providerMode).toBe('local');
  expect(facts.operations.networkDump).toEqual({ available: true });
  expect(facts.operations.listApps).toEqual({ available: true });
  expect(facts.operations.screenRecordingStart).toEqual({ available: true });
  expect(facts.operations.screenRecordingReattach).toEqual({ available: true });
  expect(facts.operations.screenRecordingCleanup).toEqual({ available: true });
  expect(facts.operations.appState).toEqual({ available: true });
  expect(facts.operations.ensureReady).toEqual({ available: true });
  expect(facts.operations.bootTarget).toEqual({ available: true });
  expect(facts.operations.bootTargetHeadless.available).toBe(runtimeDevice.kind === 'emulator');
  expect(facts.operations.captureSnapshot).toEqual({ available: true });
  // uiautomator reads text at a point over the same adb transport the capture uses.
  expect(facts.operations.readTextAtPoint).toEqual({ available: true });
  expect(facts.operations.captureSnapshotWithCustomActions.available).toBe(false);
  expect(facts.operations.captureSnapshotWithoutActiveApp).toEqual({ available: true });
  expect(facts.operations.setViewport).toMatchObject({ available: false });
  expect(binding.operations.setViewport).toBeUndefined();
  expect(facts.operations.captureScreenshot).toEqual({ available: true });
  // Interaction cells (R40/R41): every real Android kind drives touch and text through adb;
  // only the synthetic `simulator` row (covered below) lacks a device behind it.
  expect(facts.operations.focusPoint).toEqual({ available: true });
  expect(facts.operations.typeText).toEqual({ available: true });
  expect(facts.operations.hoverPoint).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: 'hover raises pointer hover state and is available on web targets only. On touch platforms use longpress for hold gestures.',
  });
  expect(binding.operations.focusPoint).toBeTypeOf('function');
  expect(binding.operations.typeText).toBeTypeOf('function');
  expect(binding.operations.captureScreenshot).toBeTypeOf('function');
  expect(binding.operations.captureSnapshot).toBeTypeOf('function');
  expect(binding.operations.readTextAtPoint).toBeTypeOf('function');

  await expect(binding.operations.ensureReady?.({})).resolves.toMatchObject({
    id: runtimeDevice.id,
    booted: true,
  });
  await expect(
    binding.operations.listApps?.({ device: runtimeDevice, filter: 'all' }),
  ).resolves.toEqual([{ id: 'com.example.app', name: 'Example' }]);
  expect(deviceCall).toHaveBeenCalledWith(
    runtimeDevice.id,
    expect.arrayContaining(['query-activities']),
    expect.objectContaining({ allowFailure: true }),
  );

  await expect(binding.operations.bootTarget?.({})).resolves.toMatchObject({
    id: runtimeDevice.id,
    booted: true,
  });
  await expect(binding.operations.appState?.()).resolves.toEqual({
    package: 'com.example.app',
    activity: '.MainActivity',
  });
  expect(deviceCall).toHaveBeenCalledWith(
    runtimeDevice.id,
    ['shell', 'dumpsys', 'window', 'windows'],
    expect.objectContaining({ allowFailure: true }),
  );

  if (runtimeDevice.kind === 'emulator') {
    await expect(binding.operations.bootTargetHeadless?.({})).resolves.toMatchObject({
      id: runtimeDevice.id,
      booted: true,
    });
  } else {
    expect(binding.operations.bootTargetHeadless).toBeUndefined();
  }
});

test('rejects the non-discovered Android simulator cell for appstate', async () => {
  const runtimeDevice = { ...ANDROID_EMULATOR, kind: 'simulator' as const };
  const host = androidRuntimeHost({
    deviceReadiness: { android: { ensureReady: async (selected: DeviceInfo) => selected } },
  });
  const binding = await bindOrdinary(createAndroidPlatformRuntime(host), runtimeDevice);

  expect(binding.facts.operations.appState).toEqual(appStateUnavailable);
  expect(binding.operations.appState).toBeUndefined();
});

test.each([
  ['emulator', ANDROID_EMULATOR],
  ['device', { ...ANDROID_EMULATOR, kind: 'device' as const }],
  ['unknown', UNKNOWN_KIND_DEVICE],
])(
  'classifies Android %s back/home/orientation/keyboard facts through the shared touch gate',
  async (_name, runtimeDevice) => {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    const { facts } = binding;

    // back/home/orientation/keyboard status+dismiss+enter all ride the same adb-driven touch
    // gate as focus/type: available for every real Android kind, parity with the retired buckets.
    for (const operation of [
      'back',
      'home',
      'setOrientation',
      'unlockOrientation',
      'keyboardStatus',
      'keyboardDismiss',
      'keyboardEnter',
    ] as const) {
      expect(facts.operations[operation]).toEqual({ available: true });
      expect(binding.operations[operation]).toBeTypeOf('function');
    }

    // tv-remote additionally requires a real TV target; none of these rows carry one.
    expect(facts.operations.tvRemote).toEqual({
      available: false,
      reason: 'unsupported-device-kind',
      hint: 'tv-remote is supported only on Android TV targets.',
    });
    expect(binding.operations.tvRemote).toBeUndefined();
  },
);

// Every `hardware-button` cell the command vocabulary declares, parsed from the command's own
// names: a key added to the vocabulary is admitted/refused here without restating the list.
const HARDWARE_BUTTON_CELLS = HARDWARE_BUTTON_NAMES.map((name) =>
  parseHardwareButtonPositionals([name]),
);

test('Android admits the hardware-button facts on phones and tablets and refuses a TV target', async () => {
  for (const runtimeDevice of [
    ANDROID_EMULATOR,
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    UNKNOWN_KIND_DEVICE,
  ]) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    // One `input keyevent` each on the same adb path `home` rides, on every kind with a device.
    for (const operation of HARDWARE_BUTTON_CELLS) {
      expect(binding.facts.operations[operation]).toEqual({ available: true });
      expect(binding.operations[operation]).toBeTypeOf('function');
    }
  }

  // A TV target has no phone volume/power/media semantics; the refusal points at `tv-remote`.
  const tvDevice = { ...ANDROID_EMULATOR, kind: 'emulator' as const, target: 'tv' as const };
  const tv = await bindOrdinary(createAndroidPlatformRuntime(androidNavigationHost()), tvDevice);
  for (const operation of HARDWARE_BUTTON_CELLS) {
    expect(tv.facts.operations[operation]).toEqual({
      available: false,
      reason: 'unsupported-device-kind',
      hint: 'hardware-button is not supported on Android TV targets; use tv-remote.',
    });
    expect(tv.operations[operation]).toBeUndefined();
  }

  // The synthetic `simulator` row has no device behind it, and its refusal names the hardware
  // keys rather than borrowing another command's sentence.
  const synthetic = await bindOrdinary(createAndroidPlatformRuntime(androidNavigationHost()), {
    ...ANDROID_EMULATOR,
    kind: 'simulator' as const,
  });
  for (const operation of HARDWARE_BUTTON_CELLS) {
    expect(synthetic.facts.operations[operation]).toEqual({
      available: false,
      reason: 'unsupported-device-kind',
      hint: 'hardware-button is supported on Android emulators and physical devices.',
    });
    expect(synthetic.operations[operation]).toBeUndefined();
  }
});

test('Android admits the lock-screen facts on phones and tablets and refuses a TV target', async () => {
  const cells = ['lockScreen', 'unlockScreen', 'lockScreenStatus'] as const;
  for (const runtimeDevice of [
    ANDROID_EMULATOR,
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    UNKNOWN_KIND_DEVICE,
  ]) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    for (const operation of cells) {
      expect(binding.facts.operations[operation]).toEqual({ available: true });
      expect(binding.operations[operation]).toBeTypeOf('function');
    }
  }

  const refusals = [
    [{ ...ANDROID_EMULATOR, target: 'tv' as const }, 'unsupported-platform-leaf'],
    [{ ...ANDROID_EMULATOR, kind: 'simulator' as const }, 'unsupported-device-kind'],
  ] as const;
  for (const [runtimeDevice, reason] of refusals) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    for (const operation of cells) {
      expect(binding.facts.operations[operation]).toMatchObject({ available: false, reason });
      expect(binding.operations[operation]).toBeUndefined();
    }
  }
});

test('admits Android tv-remote only for a real TV target', async () => {
  const tvDevice = { ...ANDROID_EMULATOR, kind: 'emulator' as const, target: 'tv' as const };
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost()),
    tvDevice,
  );

  expect(binding.facts.operations.tvRemote).toEqual({ available: true });
  expect(binding.operations.tvRemote).toBeTypeOf('function');
});

test('Android does not expose the Apple VoiceOver service', async () => {
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost()),
    ANDROID_EMULATOR,
  );
  expect(binding.facts.operations.voiceOver).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: expect.stringContaining('VoiceOver'),
  });
  expect(binding.operations.voiceOver).toBeUndefined();
});

test('Android refuses the action-button fact on every kind', async () => {
  for (const runtimeDevice of [
    ANDROID_EMULATOR,
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    UNKNOWN_KIND_DEVICE,
  ]) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    // No `input keyevent` reaches a Shortcut the way an iPhone Action Button press does, so this
    // is the system-button family refusal on every kind rather than the touch gate `home` rides.
    expect(binding.facts.operations.actionButton).toEqual({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'Android has no key event for this system button.',
    });
    expect(binding.operations.actionButton).toBeUndefined();
  }
});

test('Android admits the shake fact on emulators and refuses every other kind', async () => {
  const emulator = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost()),
    ANDROID_EMULATOR,
  );
  expect(emulator.facts.operations.shake).toEqual({ available: true });
  expect(emulator.operations.shake).toEqual(expect.any(Function));

  for (const runtimeDevice of [
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    UNKNOWN_KIND_DEVICE,
  ]) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    expect(binding.facts.operations.shake).toMatchObject({
      available: false,
      reason: 'unsupported-device-kind',
    });
    expect(binding.operations.shake).toBeUndefined();
  }

  const tv = await bindOrdinary(createAndroidPlatformRuntime(androidNavigationHost()), {
    ...ANDROID_EMULATOR,
    target: 'tv' as const,
  });
  expect(tv.facts.operations.shake).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(tv.operations.shake).toBeUndefined();
});

test('Android admits the fold fact on emulators and refuses every other kind', async () => {
  const emulator = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost()),
    ANDROID_EMULATOR,
  );
  expect(emulator.facts.operations.setFoldPose).toEqual({ available: true });
  expect(emulator.operations.setFoldPose).toEqual(expect.any(Function));
  for (const runtimeDevice of [
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    { ...ANDROID_EMULATOR, kind: 'simulator' as const },
    UNKNOWN_KIND_DEVICE,
  ]) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    // The emulator console is the only Android posture control; a physical foldable is folded
    // by hand, so this is the kind refusal rather than the touch gate `orientation` rides.
    expect(binding.facts.operations.setFoldPose).toMatchObject({
      available: false,
      reason: 'unsupported-device-kind',
    });
    expect(binding.operations.setFoldPose).toBeUndefined();
  }
});

test('Android admits the telephony fact on emulators and refuses every other kind', async () => {
  const emulator = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost()),
    ANDROID_EMULATOR,
  );
  expect(emulator.facts.operations.sendTelephonyEvent).toEqual({ available: true });
  expect(emulator.operations.sendTelephonyEvent).toEqual(expect.any(Function));
  for (const runtimeDevice of [
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    { ...ANDROID_EMULATOR, kind: 'simulator' as const },
    UNKNOWN_KIND_DEVICE,
  ]) {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      runtimeDevice,
    );
    expect(binding.facts.operations.sendTelephonyEvent).toMatchObject({
      available: false,
      reason: 'unsupported-device-kind',
      hint: expect.stringContaining('physical device has no console'),
    });
    expect(binding.operations.sendTelephonyEvent).toBeUndefined();
  }
});

// R55 parity: the retired `clipboard` bucket was `ANDROID_ALL` (emulator/device/unknown) with no
// Android admission closure, so `cmd clipboard get/set text` is admitted on every real kind and
// refused only on the synthetic `simulator` row the bucket never listed. (`unknown` is the
// bucket's name for a device with no declared kind, which `DeviceKind` cannot express.)
// #2685: the read leg rides the test IME instead, so on a real kind its fact follows the active
// IME — admitted with the IME active, refused without it.
test('admits both clipboard halves and the app switcher on every real Android kind', async () => {
  for (const kind of ['emulator', 'device'] as const) {
    const device = { ...ANDROID_EMULATOR, id: `android-${kind}`, kind };
    const withoutIme = await bindOrdinary(
      createAndroidPlatformRuntime(androidNavigationHost()),
      device,
    );
    expect(withoutIme.facts.operations.readClipboard).toMatchObject({ available: false });
    expect(withoutIme.operations.readClipboard).toBeUndefined();
    const host = androidNavigationHost();
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime({
        ...host,
        androidTools: {
          ...host.androidTools!,
          probeClipboardRead: async () => 'supported' as const,
        },
      }),
      device,
    );
    expect(binding.facts.operations.readClipboard).toEqual({ available: true });
    expect(binding.facts.operations.writeClipboard).toEqual({ available: true });
    expect(binding.operations.readClipboard).toBeTypeOf('function');
    expect(binding.operations.writeClipboard).toBeTypeOf('function');
    // R56: `app-switcher` shares `home`'s cell — one `input keyevent` on every real kind.
    expect(binding.facts.operations.appSwitcher).toEqual({ available: true });
    expect(binding.operations.appSwitcher).toBeTypeOf('function');
    // R57: the deep link opens through `am start` on the same cell.
    expect(binding.facts.operations.triggerAppEvent).toEqual({ available: true });
    expect(binding.operations.triggerAppEvent).toBeTypeOf('function');
    // R58: settings run over adb (`appops`, `settings put`, `pm clear`, `cmd alarm`, `app_process`,
    // …) on both emulators and physical devices, and so does the read leg (`settings get system
    // font_scale`).
    const { setSetting, readSetting } = binding.facts.operations;
    for (const setting of ANDROID_SETTINGS) {
      expect(runtimeSubjectFact(setSetting, setting)).toEqual({ available: true });
    }
    expect(runtimeSubjectFact(setSetting, 'timezone')).toEqual({ available: true });
    expect(runtimeSubjectFact(setSetting, 'locale')).toEqual({ available: true });
    expect(runtimeSubjectFact(setSetting, 'reset-keychain')).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
    expect(binding.operations.setSetting).toBeTypeOf('function');
    expect(runtimeSubjectFact(readSetting, 'text-size')).toEqual({ available: true });
    expect(runtimeSubjectFact(setSetting, 'dnd')).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
    expect(runtimeSubjectFact(readSetting, 'dnd')).toEqual({ available: true });
    expect(binding.operations.readSetting).toBeTypeOf('function');
    // R59: all four alert legs read the same dump and tap with the same `input tap`.
    for (const operation of ['readAlert', 'awaitAlert', 'acceptAlert', 'dismissAlert'] as const) {
      expect(binding.facts.operations[operation]).toEqual({ available: true });
      expect(binding.operations[operation]).toBeTypeOf('function');
    }
  }
});

test('the synthetic Android simulator cell refuses back/home/orientation/keyboard like every other touch operation', async () => {
  const simulatorDevice = {
    ...ANDROID_EMULATOR,
    id: 'android-simulator',
    kind: 'simulator' as const,
  };
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost()),
    simulatorDevice,
  );
  const { facts } = binding;

  for (const operation of [
    'back',
    'home',
    'setOrientation',
    'unlockOrientation',
    'tvRemote',
    'keyboardStatus',
    'keyboardDismiss',
    'keyboardEnter',
    'readClipboard',
    'writeClipboard',
    'appSwitcher',
    'volumeUp',
    'volumeDown',
    'power',
    'triggerAppEvent',
    'setSetting',
    'readAlert',
    'awaitAlert',
    'acceptAlert',
    'dismissAlert',
  ] as const) {
    expect(facts.operations[operation].available).toBe(false);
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
  [
    'emulator',
    ANDROID_EMULATOR,
    {
      openTarget: true,
      prepareAppleRunner: false,
      closeTarget: true,
      runtimeHints: true,
      portReverse: false,
    },
  ],
  [
    'device',
    { ...ANDROID_EMULATOR, kind: 'device' as const },
    {
      openTarget: true,
      prepareAppleRunner: false,
      closeTarget: true,
      runtimeHints: true,
      portReverse: false,
    },
  ],
  [
    'synthetic simulator',
    { ...ANDROID_EMULATOR, id: 'android-simulator', kind: 'simulator' as const },
    {
      openTarget: false,
      prepareAppleRunner: false,
      closeTarget: false,
      runtimeHints: false,
      portReverse: false,
    },
  ],
] satisfies ReadonlyArray<readonly [string, DeviceInfo, LegacyLifecycleCell]>)(
  'classifies the Android %s lifecycle denominator against the legacy dispatch cell',
  async (_name, runtimeDevice, legacy) => {
    const binding = await bindOrdinary(
      createAndroidPlatformRuntime(androidRuntimeHost()),
      runtimeDevice,
    );
    const { facts } = binding;
    expect(facts.device.providerMode).toBe('local');
    expect(facts.operations.networkDump).toEqual({ available: true });
    expect(facts.operations.screenRecordingStart).toEqual({ available: true });
    expect(facts.operations.screenRecordingReattach).toEqual({ available: true });
    expect(facts.operations.screenRecordingCleanup).toEqual({ available: true });
    expect(facts.operations.ensureReady).toEqual({ available: true });
    expect(facts.operations.bootTarget).toEqual({ available: true });
    expect(facts.operations.bootTargetHeadless.available).toBe(runtimeDevice.kind === 'emulator');
    expect(facts.operations.captureSnapshot.available).toBe(runtimeDevice.kind !== 'simulator');
    expect(facts.operations.readTextAtPoint.available).toBe(runtimeDevice.kind !== 'simulator');
    // R40/R41: the synthetic simulator row is the one Android cell with no adb touch or text.
    expect(facts.operations.focusPoint.available).toBe(runtimeDevice.kind !== 'simulator');
    expect(facts.operations.typeText.available).toBe(runtimeDevice.kind !== 'simulator');
    expect(binding.operations.focusPoint).toBeTypeOf(
      runtimeDevice.kind === 'simulator' ? 'undefined' : 'function',
    );
    expect(binding.operations.typeText).toBeTypeOf(
      runtimeDevice.kind === 'simulator' ? 'undefined' : 'function',
    );
    expect(binding.operations.captureSnapshot).toBeTypeOf(
      runtimeDevice.kind === 'simulator' ? 'undefined' : 'function',
    );
    expectLifecycleFacts(binding, legacy);
  },
);

function expectLifecycleFacts(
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

// R52/R53: the Android gesture-tier and scroll cells. The one gate the retired
// `requireGestureSupported` carried on Android was the TV target, which it applied to two-contact
// synthesis and to target-authored drag but never to a plain one-contact fling or pan.
test.each([
  // name, device, plan, multiTouch, drag, scroll
  ['emulator', ANDROID_EMULATOR, true, true, true, true],
  ['physical device', { ...ANDROID_EMULATOR, kind: 'device' as const }, true, true, true, true],
  ['unknown kind', UNKNOWN_KIND_DEVICE, true, true, true, true],
  ['TV target', { ...ANDROID_EMULATOR, target: 'tv' as const }, true, false, false, true],
  [
    'synthetic simulator row',
    { ...ANDROID_EMULATOR, kind: 'simulator' as const },
    false,
    false,
    false,
    false,
  ],
])(
  'declares the Android %s gesture and scroll cells',
  async (_name, runtimeDevice, plan, multiTouch, drag, scroll) => {
    const facts = await createAndroidPlatformRuntime(gestureHost()).inspectFacts(runtimeDevice);
    expect(facts.operations.performGesturePlan.available).toBe(plan);
    // Android honors a direction-authored fling's speed semantics, so it shares the plan cell.
    expect(facts.operations.performDirectionalFlingPlan.available).toBe(plan);
    expect(facts.operations.performMultiTouchGesturePlan.available).toBe(multiTouch);
    expect(facts.operations.performTargetAuthoredDrag.available).toBe(drag);
    expect(facts.operations.gestureViewport.available).toBe(plan);
    expect(facts.operations.scrollDirection.available).toBe(scroll);
  },
);

test('carries the retired Android TV hints verbatim', async () => {
  const facts = await createAndroidPlatformRuntime(gestureHost()).inspectFacts({
    ...ANDROID_EMULATOR,
    target: 'tv',
  });
  expect(facts.operations.performMultiTouchGesturePlan).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: 'Android TV has no touch input — this gesture is supported on Android phones, tablets, iOS, and iPadOS.',
  });
  expect(facts.operations.performTargetAuthoredDrag).toMatchObject({
    available: false,
    hint: expect.stringContaining('source hold, timed movement, and destination hold'),
  });
});

test('binds only the Android gesture tiers the target admitted', async () => {
  const bind = async (runtimeDevice: DeviceInfo) =>
    await bindOrdinary(createAndroidPlatformRuntime(gestureHost()), runtimeDevice);
  const phone = await bind(ANDROID_EMULATOR);
  expect(phone.operations.performMultiTouchGesturePlan).toBeTypeOf('function');
  expect(phone.operations.scrollDirection).toBeTypeOf('function');
  const tv = await bind({ ...ANDROID_EMULATOR, target: 'tv' });
  expect(tv.operations.performGesturePlan).toBeTypeOf('function');
  expect(tv.operations.performMultiTouchGesturePlan).toBeUndefined();
  expect(tv.operations.performTargetAuthoredDrag).toBeUndefined();
});

function gestureHost(): PlatformRuntimeHost {
  return androidRuntimeHost({
    screenRecording: { android: { resolve: async () => ({ mode: 'local' as const }) } },
  });
}

// R55 defect, found on a Pixel 9 Pro XL / Android 36 emulator: the retired bucket admitted both
// clipboard halves on every real Android kind, `capabilities` advertised `clipboard`, and
// `clipboard read` then failed with `UNSUPPORTED_OPERATION` from the leaf. Admission now probes
// the same condition the write leaf checks, so a build with no clipboard shell command refuses
// the write up front. The read rides its own route (#2685) and refuses on the test IME's absence.
test('refuses both clipboard halves when the build reports no clipboard shell', async () => {
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost(async () => 'unsupported')),
    { ...ANDROID_EMULATOR, id: 'android-no-clipboard-shell', kind: 'device' },
  );

  expect(binding.facts.operations.writeClipboard).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(binding.operations.writeClipboard).toBeUndefined();
  // The read leg refuses on its route's condition, not the build's shell command set.
  expect(binding.facts.operations.readClipboard).toMatchObject({
    available: false,
    reason: 'android_clipboard_read_route_unavailable',
  });
  expect(binding.facts.operations.readClipboard).toMatchObject({
    hint: expect.stringContaining('--test-ime'),
  });
  expect(binding.operations.readClipboard).toBeUndefined();
  // The probe is scoped to the clipboard; neighbouring adb-driven cells stay admitted.
  expect(binding.facts.operations.appSwitcher).toEqual({ available: true });
});

test.each([['supported'], ['unsupported']] as const)(
  'caches a definitive %s verdict instead of re-probing per inspection',
  async (verdict) => {
    const probe = vi.fn(async () => verdict);
    const runtime = createAndroidPlatformRuntime(androidNavigationHost(probe));
    const target = {
      ...ANDROID_EMULATOR,
      id: `android-probe-cache-${verdict}`,
      kind: 'device' as const,
    };

    await runtime.inspectFacts(target);
    await runtime.inspectFacts(target);

    expect(probe).toHaveBeenCalledTimes(1);
  },
);

// The failure path is the one that recreates the defect if it guesses. A probe that never got an
// answer must not report the clipboard available — execution would then refuse the very capability
// `capabilities` advertised — and must not be remembered, or one transport blip decides the
// question for the owner's whole life.
test('a failed probe refuses rather than fabricating availability', async () => {
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime(androidNavigationHost(async () => 'probe-failed')),
    { ...ANDROID_EMULATOR, id: 'android-probe-failed', kind: 'device' },
  );

  expect(binding.facts.operations.writeClipboard).toMatchObject({ available: false });
  expect(binding.operations.writeClipboard).toBeUndefined();
  // The refusal says it could not determine support, not that the build lacks it.
  const fact = binding.facts.operations.writeClipboard;
  expect(fact.available === false && String(fact.hint)).toMatch(/could not determine/i);
});

test('a failed probe is not cached, so the next inspection asks again', async () => {
  const probe = vi
    .fn<() => Promise<AndroidClipboardShellSupport>>()
    .mockResolvedValueOnce('probe-failed')
    .mockResolvedValue('supported');
  const runtime = createAndroidPlatformRuntime(androidNavigationHost(probe));
  const target = { ...ANDROID_EMULATOR, id: 'android-probe-retry', kind: 'device' as const };

  const first = await runtime.inspectFacts(target);
  const second = await runtime.inspectFacts(target);

  expect(first.operations.writeClipboard.available).toBe(false);
  expect(second.operations.writeClipboard.available).toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

test('a host with no clipboard probe refuses rather than assuming support', async () => {
  const host = androidNavigationHost();
  const withoutProbe = { ...host, androidTools: {} } as unknown as PlatformRuntimeHost;

  const facts = await createAndroidPlatformRuntime(withoutProbe).inspectFacts(
    { ...ANDROID_EMULATOR, id: 'android-no-probe', kind: 'device' },
    ['readClipboard', 'writeClipboard'],
  );

  expect(facts.operations.readClipboard).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
    hint: expect.stringContaining('provider'),
  });
  expect(facts.operations.writeClipboard.available).toBe(false);
});

// #2685: the read leg's fact is the test IME's presence, checked live — never the shell probe's
// verdict, and never cached, because a session opening or closing moves it.
test('only explicit clipboard inspections probe the active keyboard', async () => {
  const host = androidNavigationHost();
  const probeClipboardRead = vi.fn(async () => 'supported' as const);
  const runtime = createAndroidPlatformRuntime({
    ...host,
    androidTools: { ...host.androidTools!, probeClipboardRead },
  });
  await runtime.inspectFacts(ANDROID_EMULATOR);
  await runtime.inspectFacts(ANDROID_EMULATOR, ['captureSnapshot']);
  expect(probeClipboardRead).not.toHaveBeenCalled();
  await runtime.inspectFacts(ANDROID_EMULATOR, ['readClipboard']);
  expect(probeClipboardRead.mock.calls).toEqual([[ANDROID_EMULATOR, 'live']]);
});

test.each([
  ['no evidence', '', {}],
  [
    'the crash dialog that the system holds for its process',
    '0\n  *APP* UID 10271 ProcessRecord{34582dc 4242:com.example.app/u0a271}\n' +
      '    user #0 uid=10271 gids={50271}\n    startElapsedTime=-1s500ms\n' +
      '     mCrashing=true [com.android.server.am.AppErrorDialog@fa3774f] mNotResponding=false\n@end\n',
    { applicationState: 'notRunning' },
  ],
])('a launch state read of one package reports %s', async (_label, processes, state) => {
  const execAdb = vi.fn(async ({ command }: { command: readonly string[] }) => ({
    exitCode: 0,
    stdout: command[1]?.includes('activity processes') ? processes : '',
    stderr: '',
  }));
  bindAndroidAdbHostStub({ execAdb });
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime(androidRuntimeHost()),
    ANDROID_EMULATOR,
  );
  const launch = { appBundleId: 'com.example.app', launchedAtMs: performance.now() - 3_000 };
  await expect(binding.operations.appState?.(launch)).resolves.toEqual(state);
  for (const [index, read] of ['exit-info', 'processes'].entries()) {
    expect(execAdb).toHaveBeenNthCalledWith(
      index + 1,
      expect.objectContaining({
        command: ['shell', expect.stringContaining(`dumpsys activity ${read} 'com.example.app'`)],
      }),
      expect.objectContaining({ timeoutMs: 3_000, signal: expect.any(AbortSignal) }),
    );
  }
  expect(execAdb).toHaveBeenCalledTimes(2);
});

test('a missing IME artifact leaves unrelated operations available without blaming adb', async () => {
  const host = androidNavigationHost();
  const runtime = createAndroidPlatformRuntime({
    ...host,
    androidTools: {
      ...host.androidTools!,
      probeClipboardRead: async () => 'setup-failed' as const,
    },
  });
  const { operations } = await runtime.inspectFacts(ANDROID_EMULATOR, ['readClipboard']);
  expect(operations.readClipboard).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
    hint: expect.stringContaining('IME helper'),
  });
  expect(operations.writeClipboard.available).toBe(true);
});

test('clipboard read distinguishes an unsupported kind from a failed probe and retries', async () => {
  const host = androidNavigationHost(async () => 'unsupported');
  const probeClipboardRead = vi
    .fn()
    .mockResolvedValueOnce('probe-failed')
    .mockResolvedValueOnce('supported');
  const runtime = createAndroidPlatformRuntime({
    ...host,
    androidTools: { ...host.androidTools!, probeClipboardRead },
  });
  const simulator = await runtime.inspectFacts({ ...ANDROID_EMULATOR, kind: 'simulator' }, [
    'readClipboard',
  ]);
  expect(simulator.operations.readClipboard).toMatchObject({
    available: false,
    reason: 'android_clipboard_read_route_unavailable',
    hint: expect.stringContaining('--test-ime'),
  });
  expect(probeClipboardRead).not.toHaveBeenCalled();
  const failed = await runtime.inspectFacts(ANDROID_EMULATOR, ['readClipboard']);
  expect(failed.operations.readClipboard).toMatchObject({
    available: false,
    reason: 'android_clipboard_read_probe_failed',
    hint: expect.stringContaining('adb'),
  });
  expect(
    (await runtime.inspectFacts(ANDROID_EMULATOR, ['readClipboard'])).operations.readClipboard
      .available,
  ).toBe(true);
});

test('the clipboard read fact follows the live helper probe independently of shell writes', async () => {
  const shell = vi.fn(async () => 'unsupported' as const);
  const host = androidNavigationHost(shell);
  const probeClipboardRead = vi
    .fn()
    .mockResolvedValueOnce('unsupported')
    .mockResolvedValueOnce('supported')
    .mockResolvedValueOnce('unsupported');
  const runtime = createAndroidPlatformRuntime({
    ...host,
    androidTools: { ...host.androidTools!, probeClipboardRead },
  });
  const target = { ...ANDROID_EMULATOR, id: 'android-read-route', kind: 'device' as const };
  for (const available of [false, true, false]) {
    const { operations } = await runtime.inspectFacts(target, ['readClipboard']);
    expect(operations.readClipboard.available).toBe(available);
    expect(operations.writeClipboard.available).toBe(false);
  }
  expect(shell).toHaveBeenCalledTimes(1);
});

function deviceSerial(invocation: AndroidAdbInvocation): string {
  if (invocation.target.selector.kind !== 'serial') throw new Error('expected a serial target');
  return invocation.target.selector.serial;
}

test('an Android capture refuses an explicit runner request at its own binding', async () => {
  const screenshot = vi.fn(async () => ({}));
  const resolve = vi.fn(async () => ({ screenshot }) as unknown as Interactor);
  const binding = await bindOrdinary(
    createAndroidPlatformRuntime({
      ...androidRuntimeHost(),
      localInteractors: { resolve },
    }),
    ANDROID_EMULATOR,
  );

  await expect(
    binding.operations.captureScreenshot!({
      outPath: '/tmp/runner.png',
      options: { captureBackend: 'runner' },
    }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: expect.stringContaining('adb'),
    details: { reason: 'screenshot-capture-backend-unsupported' },
  });
  expect(resolve).not.toHaveBeenCalled();
});
