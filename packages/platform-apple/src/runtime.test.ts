import { bindTestCommandHost } from '@agent-device/test-kit';
import { expect, test, vi } from 'vitest';

vi.mock('./core/app-resolution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./core/app-resolution.ts')>()),
  listIosApps: vi.fn(async () => [{ bundleId: 'com.example.app', name: 'Example' }]),
}));

import { listIosApps } from './core/app-resolution.ts';
import type { DeviceBinding, RuntimeFacts } from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { SnapshotRuntimeHost } from '@agent-device/contracts/snapshot-runtime';
import {
  SESSION_SURFACES,
  type MacOsSurfaceBackend,
  type SessionSurface,
} from '@agent-device/contracts/session';
import { HOVER_UNAVAILABLE_HINT } from '@agent-device/contracts/touch-runtime';
import type { AppleOS, DeviceInfo } from '@agent-device/kernel/device';
import { createApplePlatformRuntime } from './runtime.ts';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import {
  bindAbsentMacOsLeafFixture,
  bindMacOsLeafFixture,
} from './__tests__/macos-leaf.fixtures.ts';

bindTestCommandHost();

const presentIosAcquisition: SnapshotRuntimeHost['presentIosAcquisition'] = async () => ({
  backend: 'xctest',
  producer: 'appium-source',
  nodes: [],
});

function appleDevice(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    platform: 'apple',
    appleOs: 'ios',
    id: 'apple-fact',
    name: 'Apple',
    kind: 'simulator',
    target: 'mobile',
    booted: true,
    ...overrides,
  };
}

const leaves = {
  ios: appleDevice(),
  ipados: appleDevice({ appleOs: 'ipados' }),
  tvos: appleDevice({ appleOs: 'tvos', target: 'tv' }),
  macos: appleDevice({ appleOs: 'macos', kind: 'device', target: 'desktop' }),
  visionos: appleDevice({ appleOs: 'visionos' }),
  watchos: appleDevice({ appleOs: 'watchos' }),
} satisfies Record<AppleOS, DeviceInfo>;

// watchOS admits its own operation set (`os/watchos/facts.ts`), tested in that leaf. The cross-leaf
// tables below cover the other Apple OSes.
const { watchos: _watchos, ...leavesWithoutWatch } = leaves;

// #1542 wiring on the owner side: the CONDITIONAL live selector read must be advertised AND
// bound on every leaf the kind cell covers, and absent on the macOS desktop. Dropping
// `...selectorQueryOperations` from the binding (while the fact stays available) breaks the
// second expectation here; mis-declaring the fact breaks the first.
test.each([
  ['iOS simulator', leaves.ios, true],
  ['iOS physical device', appleDevice({ kind: 'device' }), true],
  ['macOS host', leaves.macos, false],
] as const)(
  'binds the querySelector read on the %s leaf per its fact',
  async (_name, device, advertised) => {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    expect(binding.facts.operations.querySelector.available).toBe(advertised);
    expect(binding.operations.querySelector).toBeTypeOf(advertised ? 'function' : 'undefined');
  },
);

test('tvOS audio capture availability follows the exact host-owned runtime fact', async () => {
  const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
    device: leaves.tvos,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  expect(binding.facts.operations.audioProbeStart).toEqual(
    process.platform === 'darwin'
      ? { available: true }
      : {
          available: false,
          reason: 'unsupported-device-backend',
          hint: 'audio probe capture requires a macOS host.',
        },
  );
});

/**
 * The runner reads the session app's state wherever it runs: every iOS-family leaf. macOS keeps the
 * refusal that names the missing foreground probe.
 */
function expectAppStateFact(
  device: DeviceInfo,
  binding: Awaited<ReturnType<ReturnType<typeof createApplePlatformRuntime>['bind']>>,
): void {
  if (device.appleOs === 'macos') {
    expect(binding.facts.operations.appState).toEqual({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: expect.stringContaining('no sessionless foreground probe'),
    });
    expect(binding.operations.appState).toBeUndefined();
    return;
  }
  expect(binding.facts.operations.appState).toEqual({ available: true });
  expect(binding.operations.appState).toBeTypeOf('function');
}

test.each([
  ['iOS simulator', leaves.ios, true, undefined],
  [
    'iOS physical CoreDevice',
    appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    true,
    undefined,
  ],
  [
    'iOS physical XCTest',
    appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'xctest' }),
    false,
    'CoreDevice-backed physical iOS device',
  ],
  ['iPadOS simulator', leaves.ipados, true, undefined],
  ['tvOS simulator', leaves.tvos, true, undefined],
  ['macOS host', leaves.macos, true, undefined],
  ['visionOS simulator', leaves.visionos, true, undefined],
])('classifies the %s leaf explicitly', async (_name, device, available, hint) => {
  const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  const { facts } = binding;
  expect(facts.device.providerMode).toBe('local');
  expectAppStateFact(device, binding);
  expect(facts.operations.networkDump).toEqual({ available: true });
  expect(facts.operations.listApps.available).toBe(device.iosPhysicalDeviceBackend !== 'xctest');
  // R40/R41: touch and text ride the Apple interactor, which exists for the simulator and
  // physical device kinds — every leaf in this table is one of those two, so both cells are
  // available across it (parity with the retired buckets).
  expect(facts.operations.focusPoint).toEqual({ available: true });
  expect(facts.operations.typeText).toEqual({ available: true });
  expect(binding.operations.focusPoint).toBeTypeOf('function');
  expect(binding.operations.typeText).toBeTypeOf('function');
  for (const operation of ['appLogInspect', 'appLogDoctor', 'appLogStart'] as const) {
    const fact = facts.operations[operation];
    expect(fact.available).toBe(available);
    if (!available && hint) expect(fact).toHaveProperty('hint', expect.stringContaining(hint));
  }
  for (const operation of [
    'screenRecordingStart',
    'screenRecordingReattach',
    'screenRecordingCleanup',
  ] as const) {
    expect(facts.operations[operation].available).toBe(available);
  }
  expectApplePerfAvailability(binding, available);
  if (device.iosPhysicalDeviceBackend === 'xctest') {
    expect(facts.operations.screenRecordingStart).toMatchObject({
      hint: expect.stringContaining('CoreDevice-backed physical iOS device'),
    });
  }
  expect(facts.operations.ensureReady.available).toBe(true);
  expect(facts.operations.bootTarget.available).toBe(device.appleOs !== 'macos');
  expect(facts.operations.bootTargetHeadless.available).toBe(false);
  expect(facts.operations.setViewport).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: 'viewport resizes web targets only (--platform web). Apple screen geometry is fixed by the selected simulator or device type — open a different simulator to test another screen size.',
  });
  expect(binding.operations.setViewport).toBeUndefined();
  expectAppleCaptureAvailability(binding);
  expectAppleSnapshotAvailability(binding, device);
});

function expectApplePerfAvailability(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  available: boolean,
): void {
  for (const operation of [
    'perfFrames',
    'perfMemorySample',
    'perfMemorySnapshot',
    'perfNativeCaptureStart',
    'perfNativeCaptureReattach',
    'perfNativeCaptureCleanup',
    'perfProfileReport',
  ] as const) {
    expect(binding.facts.operations[operation].available).toBe(available);
    expect(binding.operations[operation]).toBeTypeOf(available ? 'function' : 'undefined');
  }
}

function expectAppleCaptureAvailability(binding: DeviceBinding<PlatformRuntimeOperations>): void {
  expect(binding.facts.operations.captureScreenshot.available).toBe(true);
  expect(binding.operations.captureScreenshot).toBeTypeOf('function');
}

function expectAppleSnapshotAvailability(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  device: DeviceInfo,
): void {
  expect(binding.facts.operations.captureSnapshot.available).toBe(true);
  expect(binding.facts.operations.captureSnapshotWithCustomActions.available).toBe(
    device.appleOs !== 'macos' && device.kind === 'simulator',
  );
  expect(binding.facts.operations.captureSnapshotWithoutActiveApp.available).toBe(
    device.appleOs === 'macos',
  );
  expect(binding.operations.captureSnapshot).toBeTypeOf('function');
  expect(binding.facts.operations.readTextAtPoint.available).toBe(true);
  expect(binding.operations.readTextAtPoint).toBeTypeOf('function');
}

test.each(Object.entries(leavesWithoutWatch))(
  'classifies back/home/app-switcher/orientation/tv-remote/keyboard facts for the %s leaf',
  async (_name, device) => {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    expectNavigationAndKeyboardFacts(binding, device);
  },
);

test('a misspelled macOS app backend fails macOS bindings only', async () => {
  vi.stubEnv('AGENT_DEVICE_MACOS_APP_BACKEND', 'nativ');
  try {
    const runtime = createApplePlatformRuntime(platformRuntimeHostFixture());
    const bind = (device: DeviceInfo) =>
      runtime.bind({
        device,
        intent: { kind: 'ordinary' },
        scope: {
          signal: new AbortController().signal,
          diagnostics: { emit: () => {} },
          progress: { report: () => {} },
        },
      });
    await expect(bind(leaves.ios)).resolves.toBeDefined();
    await expect(bind(leaves.macos)).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('the native macOS app backend refuses what the installed leaf names before dispatch', async () => {
  vi.stubEnv('AGENT_DEVICE_MACOS_APP_BACKEND', 'native');
  const refused = { available: false, reason: 'unsupported-device-backend' } as const;
  const leaf = bindMacOsLeafFixture({
    nativeBackendFacts: async () => ({
      screenRecordingStart: refused,
      prepareAppleRunner: refused,
      back: refused,
    }),
  });
  try {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device: leaves.macos,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    for (const operation of ['screenRecordingStart', 'prepareAppleRunner', 'back'] as const) {
      expect(binding.facts.operations[operation]).toMatchObject({
        available: false,
        reason: 'unsupported-device-backend',
      });
      expect(binding.operations[operation]).toBeTypeOf('undefined');
    }
    expect(binding.facts.operations.tapPoint).toEqual({ available: true });
    expect(leaf.calls.map(({ operation }) => operation)).toContain('nativeBackendFacts');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('the native macOS app backend answers facts without the installed leaf', async () => {
  vi.stubEnv('AGENT_DEVICE_MACOS_APP_BACKEND', 'native');
  bindAbsentMacOsLeafFixture();
  try {
    // The backend is a daemon setting, so the lookup must answer its table for a Mac it cannot
    // drive rather than raise the leaf's install outcome: listing facts is not a macOS call.
    const facts = await createApplePlatformRuntime(platformRuntimeHostFixture()).inspectFacts(
      leaves.macos,
    );
    expect(facts.operations.screenRecordingStart).toEqual({ available: true });
    expect(facts.operations.back).toEqual({ available: true });
    expect(facts.operations.audioProbeStart).toEqual(
      process.platform === 'darwin'
        ? { available: true }
        : expect.objectContaining({ available: false }),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

test('hover has no Apple interactor route on macOS, iOS, or tvOS; the touch family reports its typed denial', async () => {
  for (const device of [leaves.macos, leaves.ios, leaves.tvos]) {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    const hoverDenial = {
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: HOVER_UNAVAILABLE_HINT,
    };
    expect(binding.facts.operations.hoverPoint).toEqual(hoverDenial);
    expect(binding.facts.operations.hoverRef).toEqual(hoverDenial);
    expect(binding.operations.hoverPoint).toBeTypeOf('undefined');
    expect(binding.operations.hoverRef).toBeTypeOf('undefined');
  }
});

test.each(Object.entries(leavesWithoutWatch))(
  'classifies the action-button fact for the %s leaf',
  async (_name, device) => {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    expectActionButtonFact(binding, device);
  },
);

// The volume keys are the hardware-button cells Apple can press: `XCUIDevice.press(.volumeUp/
// .volumeDown)` is simulator-unavailable in the XCUITest header, so only a physical iPhone or
// iPad admits them. Each refusal names its own axis: the iOS-family simulator hears the kind
// refusal, tvOS/macOS/watchOS/visionOS hear the leaf refusal for having no volume key at all.
// Power and the mute/sleep/wake/media keys are the family denial on every leaf: XCUITest exposes
// no press route for any of them.
test.each([
  ...Object.entries(leavesWithoutWatch).map(([name, device]) => [name, device, false] as const),
  ['ios physical device', appleDevice({ kind: 'device' }), true] as const,
  ['ipados physical device', appleDevice({ kind: 'device', appleOs: 'ipados' }), true] as const,
  [
    'tvos physical device',
    appleDevice({ kind: 'device', appleOs: 'tvos', target: 'tv' }),
    false,
  ] as const,
])(
  'classifies the hardware-button volume facts for the %s leaf',
  async (_name, device, available) => {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    for (const operation of ['volumeUp', 'volumeDown'] as const) {
      expectOperationAvailability(binding, operation, available);
      if (available) continue;
      // The iPhone/iPad simulator refuses on the kind (XCUIDevice hides the press); every leaf
      // whose OS has no volume key refuses on the leaf, whichever kind it runs as.
      expect(binding.facts.operations[operation]).toMatchObject(
        device.appleOs === 'ios' || device.appleOs === 'ipados'
          ? {
              reason: 'unsupported-device-kind',
              hint: expect.stringContaining('physical iPhone and iPad'),
            }
          : {
              reason: 'unsupported-platform-leaf',
              hint: expect.stringContaining('this Apple leaf has none'),
            },
      );
    }
    // Power and the extended keys are the family denial on every Apple leaf: XCUITest exposes no
    // press route for any of them, so the fact — not a driver call — refuses them everywhere.
    for (const operation of [
      'power',
      'mute',
      'sleep',
      'wake',
      'mediaPlayPause',
      'mediaNext',
      'mediaPrevious',
      'mediaRewind',
      'mediaFastForward',
    ] as const) {
      expectOperationAvailability(binding, operation, false);
      expect(binding.facts.operations[operation]).toMatchObject({
        reason: 'unsupported-platform-leaf',
        hint: expect.stringContaining('No Apple leaf carries this system button'),
      });
    }
  },
);

// The runner locks through XCUIDevice's simulator-only lock button, so the iPhone and iPad
// simulator leaf is the only one admitted. A physical iPhone or iPad hears the kind refusal; every
// other OS hears the leaf refusal, whichever kind it runs as.
test.each([
  ...Object.entries(leavesWithoutWatch).map(
    ([name, device]) =>
      [name, device, name === 'ios' || name === 'ipados' ? 'available' : 'leaf'] as const,
  ),
  ['ios physical device', appleDevice({ kind: 'device' }), 'kind'] as const,
  ['ipados physical device', appleDevice({ kind: 'device', appleOs: 'ipados' }), 'kind'] as const,
])('classifies the lock-screen facts for the %s leaf', async (_name, device, verdict) => {
  const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  for (const operation of ['lockScreen', 'unlockScreen', 'lockScreenStatus'] as const) {
    expectOperationAvailability(binding, operation, verdict === 'available');
    if (verdict === 'available') continue;
    expect(binding.facts.operations[operation]).toMatchObject({
      reason: verdict === 'kind' ? 'unsupported-device-kind' : 'unsupported-platform-leaf',
    });
  }
});

test.each(Object.entries(leavesWithoutWatch))(
  'classifies the fold fact for the %s leaf',
  async (_name, device) => {
    const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    // A hinge can exist on the iPhone/iPad simulator leaf only: the macOS host is not a simulator,
    // and no other simulator OS ships a foldable. Whether this simulator is actually a foldable is
    // answered by the operation from CoreDevice's display table, not by the leaf fact.
    const available =
      device.kind === 'simulator' && (device.appleOs === 'ios' || device.appleOs === 'ipados');
    expectOperationAvailability(binding, 'setFoldPose', available);
    if (!available) {
      expect(binding.facts.operations.setFoldPose).toHaveProperty(
        'reason',
        device.kind === 'simulator' ? 'unsupported-platform-leaf' : 'unsupported-device-kind',
      );
    }
  },
);

test.each([
  ...Object.entries(leavesWithoutWatch),
  ['ios physical device', appleDevice({ kind: 'device' })],
])('refuses the telephony fact for the %s leaf', async (_name, device) => {
  const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  expect(binding.facts.operations.sendTelephonyEvent).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: expect.stringContaining('Android emulator console'),
  });
  expect(binding.operations.sendTelephonyEvent).toBeUndefined();
});

// A simulator in a scoped set is admitted by the owner's own fact: the HID send and the guest hinge
// and panel reads all run through `simctl --set`, so ADR 0025's post-dispatch verification holds.
test('admits the fold fact for a scoped simulator set and binds the pose operation', async () => {
  const scoped = appleDevice({ simulatorSetPath: '/tmp/scoped-set' });
  const binding = await createApplePlatformRuntime(platformRuntimeHostFixture()).bind({
    device: scoped,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  expect(binding.facts.operations.setFoldPose).toEqual({ available: true });
  expect(binding.operations.setFoldPose).toEqual(expect.any(Function));
});

/**
 * The Action Button is a physical control on iPhone and iPad leaves only. visionOS is the leaf that
 * separates this from `orientation`'s mobile-input reading: a headset has a Digital Crown and no
 * Action Button, so it refuses here while orientation admits it.
 */
function expectActionButtonFact(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  device: DeviceInfo,
): void {
  const available = device.appleOs === 'ios' || device.appleOs === 'ipados';
  expectOperationAvailability(binding, 'actionButton', available);
  if (!available) {
    expect(binding.facts.operations.actionButton).toHaveProperty(
      'hint',
      expect.stringContaining('Action Button is iPhone, iPad, and Apple Watch Ultra hardware'),
    );
  }
}

/** Both the fact and the bound operation function agree on availability, for one operation. */
function expectOperationAvailability(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  operation: keyof PlatformRuntimeOperations,
  available: boolean,
): void {
  expect(binding.facts.operations[operation].available).toBe(available);
  expect(binding.operations[operation]).toBeTypeOf(available ? 'function' : 'undefined');
}

function expectNavigationAndKeyboardFacts(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  device: DeviceInfo,
): void {
  // Every simulator/device leaf supports back except visionOS, which has no back gesture. tvOS
  // presses the Menu remote button.
  expectOperationAvailability(binding, 'back', device.appleOs !== 'visionos');
  if (device.appleOs === 'visionos') {
    expect(binding.facts.operations.back).toMatchObject({
      reason: 'unsupported-platform-leaf',
      hint: expect.stringContaining('visionOS has no back command'),
    });
  }

  // home and app-switcher share one springboard reading (R56): both are unavailable on macOS,
  // which drives an already-running app with no springboard. That is parity, not convenience —
  // the retired `supportsAppAndDeviceLifecycle` closure gated both off the same row.
  const springboard = device.appleOs !== 'macos';
  expectOperationAvailability(binding, 'home', springboard);
  expectOperationAvailability(binding, 'appSwitcher', springboard);

  // orientation and keyboard dismiss/enter share mobile-input eligibility: unavailable on tvOS
  // (focus-only XCUIRemote navigation) and macOS (an AppKit desktop host). `status` is
  // the narrower leg: the runner answers it from the keyboard's own key elements, an iOS-only read,
  // so visionOS is refused there even though it can press the keyboard.
  const mobileInputEligible = device.appleOs !== 'tvos' && device.appleOs !== 'macos';
  expectOperationAvailability(binding, 'setOrientation', mobileInputEligible);
  expectOperationAvailability(binding, 'unlockOrientation', false);
  expectOperationAvailability(binding, 'keyboardDismiss', mobileInputEligible);
  expectOperationAvailability(binding, 'keyboardEnter', mobileInputEligible);
  expectOperationAvailability(
    binding,
    'keyboardStatus',
    mobileInputEligible && device.appleOs !== 'visionos',
  );
  expectTvRemoteFact(binding, device);
}

/** tv-remote is available only for tvOS, which drives navigation through XCUIRemote presses. */
function expectTvRemoteFact(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  device: DeviceInfo,
): void {
  const tvRemoteAvailable = device.appleOs === 'tvos';
  expectOperationAvailability(binding, 'tvRemote', tvRemoteAvailable);
  if (!tvRemoteAvailable) {
    expect(binding.facts.operations.tvRemote).toHaveProperty(
      'hint',
      'tv-remote is supported only on tvOS devices.',
    );
  }
}

const MACOS_SURFACE_BACKENDS: Record<SessionSurface, MacOsSurfaceBackend> = {
  app: 'xctest',
  'frontmost-app': 'macos-helper',
  desktop: 'macos-helper',
  menubar: 'macos-helper',
};

test.each([
  ...SESSION_SURFACES.map((surface) => [surface, MACOS_SURFACE_BACKENDS[surface]] as const),
  [undefined, 'xctest'] as const,
])(
  'the macOS %s surface captures and finds text through the %s backend',
  async (surface, backend) => {
    const host = platformRuntimeHostFixture();
    const captureSurface = vi.fn(async () => ({
      backend: 'macos-helper' as const,
      producer: 'macos-helper' as const,
      nodes: [],
      truncated: false,
    }));
    const snapshot = vi.fn(async () => ({
      backend: 'xctest' as const,
      producer: 'apple-runner' as const,
      nodes: [],
      truncated: false,
    }));
    const findText = vi.fn(async () => ({ found: true }));
    const resolve = vi.fn(async () => ({ snapshot, findText }) as never);
    const binding = await createApplePlatformRuntime({
      ...host,
      localInteractors: { resolve },
      snapshot: { captureSurface, presentIosAcquisition },
    }).bind({
      device: leaves.macos,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    const options = { surface, appBundleId: 'com.example.app', depth: 3 };

    await binding.operations.captureSnapshot?.({ options });
    const found = await binding.operations.findText?.({ text: 'Settings', options });

    const helperRouted = backend === 'macos-helper';
    expect(captureSurface.mock.calls).toEqual(
      helperRouted ? [[leaves.macos, options, expect.any(AbortSignal)]] : [],
    );
    expect(snapshot).toHaveBeenCalledTimes(helperRouted ? 0 : 1);
    expect(findText).toHaveBeenCalledTimes(helperRouted ? 0 : 1);
    expect(found).toEqual({ found: !helperRouted });
  },
);

test('readiness and boot keep the Apple automation helper warm inside the platform runtime', async () => {
  const host = platformRuntimeHostFixture();
  const keepHot = vi.fn();
  let state = 'Shutdown';
  const runtime = createApplePlatformRuntime({
    ...host,
    appleTools: {
      ...host.appleTools,
      run: vi.fn(async (request) => {
        if (request.args.includes('list')) {
          return {
            stdout: JSON.stringify({ devices: { ios: [{ udid: 'apple-fact', state }] } }),
            stderr: '',
            exitCode: 0,
          };
        }
        if (request.args.includes('boot')) state = 'Booted';
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    },
    deviceReadiness: {
      ...host.deviceReadiness,
      appleAutomation: {
        keepHot,
        markBooted: vi.fn(),
        wasRecentlyObservedBooted: vi.fn(async () => false),
      },
    },
  });
  const device = appleDevice({ booted: false });
  const binding = await runtime.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  await binding.operations.ensureReady?.({});
  await binding.operations.bootTarget?.({});

  expect(keepHot).toHaveBeenCalledTimes(3);
  expect(keepHot).toHaveBeenNthCalledWith(1, device);
  expect(keepHot).toHaveBeenNthCalledWith(2, device);
  expect(keepHot).toHaveBeenNthCalledWith(3, device);
});

test('bootTarget forwards a --timeout budget as the Simulator boot deadline (#3004)', async () => {
  const host = platformRuntimeHostFixture();
  let state = 'Shutdown';
  const calls: Array<{ args: readonly string[]; timeoutMs?: number }> = [];
  const runtime = createApplePlatformRuntime({
    ...host,
    appleTools: {
      ...host.appleTools,
      run: vi.fn(async (request) => {
        calls.push({ args: request.args, timeoutMs: request.timeoutMs });
        if (request.args.includes('list')) {
          return {
            stdout: JSON.stringify({ devices: { ios: [{ udid: 'apple-fact', state }] } }),
            stderr: '',
            exitCode: 0,
          };
        }
        if (request.args.includes('boot')) state = 'Booted';
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    },
  });
  const device = appleDevice({ booted: false });
  const binding = await runtime.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  const deadlineAtMs = Date.now() + 45_000;
  await binding.operations.bootTarget?.({ deadlineAtMs });

  // The startup budget reaches the boot wait, same as open/prepare (#2325): every simctl call the
  // wait issues runs under the caller's --timeout budget until the absolute deadline, not a fixed
  // default. Both `boot` and `bootstatus` derive their timeout from the same deadline, so both
  // must sit within a tight window of the 45s budget - a fixed default like 10s or 30s would fail.
  const bootCall = calls.find((call) => call.args.includes('boot'));
  const bootstatusCall = calls.find((call) => call.args.includes('bootstatus'));
  expect(bootCall?.timeoutMs).toBeGreaterThan(44_900);
  expect(bootCall?.timeoutMs).toBeLessThanOrEqual(45_000);
  expect(bootstatusCall?.timeoutMs).toBeGreaterThan(44_900);
  expect(bootstatusCall?.timeoutMs).toBeLessThanOrEqual(45_000);
});

test('macOS readiness is a no-op while boot remains unavailable', async () => {
  const host = platformRuntimeHostFixture();
  const ensureConnected = vi.fn(host.deviceReadiness.applePhysical.ensureConnected);
  const binding = await createApplePlatformRuntime({
    ...host,
    deviceReadiness: {
      ...host.deviceReadiness,
      applePhysical: { ensureConnected },
    },
  }).bind({
    device: leaves.macos,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  await expect(binding.operations.ensureReady?.({})).resolves.toMatchObject({ booted: true });
  expect(ensureConnected).not.toHaveBeenCalled();
  expect(binding.operations.bootTarget).toBeUndefined();
});

test('lists Apple apps through the package-owned resolver', async () => {
  const listApps = vi.mocked(listIosApps);
  listApps.mockClear();
  const runtime = createApplePlatformRuntime(platformRuntimeHostFixture());
  const device = appleDevice();
  const binding = await runtime.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  await expect(binding.operations.listApps?.({ device, filter: 'all' })).resolves.toEqual([
    { id: 'com.example.app', name: 'Example' },
  ]);
  expect(listApps).toHaveBeenCalledWith(device, 'all');
});

type LegacyLifecycleCell = Readonly<{
  openTarget: boolean;
  prepareAppleRunner: boolean;
  closeTarget: boolean;
  runtimeHints: boolean;
  portReverse: boolean;
}>;

const LEGACY_IOS_SIMULATOR: LegacyLifecycleCell = {
  openTarget: true,
  prepareAppleRunner: true,
  closeTarget: true,
  runtimeHints: true,
  portReverse: false,
};
const LEGACY_APPLE_DEVICE: LegacyLifecycleCell = {
  openTarget: true,
  prepareAppleRunner: true,
  closeTarget: true,
  runtimeHints: false,
  portReverse: false,
};
const LEGACY_UNSUPPORTED: LegacyLifecycleCell = {
  openTarget: false,
  prepareAppleRunner: false,
  closeTarget: false,
  runtimeHints: false,
  portReverse: false,
};

// The legacy descriptor/dispatch oracle is leaf- and kind-specific. Keep the full current
// denominator here instead of deriving it from Apple family ownership or a sibling operation.
const LEGACY_APPLE_LIFECYCLE_CELLS = {
  ios: {
    simulator: LEGACY_IOS_SIMULATOR,
    emulator: LEGACY_UNSUPPORTED,
    device: LEGACY_APPLE_DEVICE,
  },
  ipados: {
    simulator: LEGACY_IOS_SIMULATOR,
    emulator: LEGACY_UNSUPPORTED,
    device: LEGACY_APPLE_DEVICE,
  },
  tvos: {
    simulator: LEGACY_IOS_SIMULATOR,
    emulator: LEGACY_UNSUPPORTED,
    device: LEGACY_APPLE_DEVICE,
  },
  macos: {
    simulator: LEGACY_APPLE_DEVICE,
    emulator: LEGACY_UNSUPPORTED,
    device: LEGACY_APPLE_DEVICE,
  },
  visionos: {
    simulator: LEGACY_IOS_SIMULATOR,
    emulator: LEGACY_UNSUPPORTED,
    device: LEGACY_APPLE_DEVICE,
  },
  watchos: {
    // A watch simulator opens and closes apps through its runner and takes no runtime hints.
    simulator: LEGACY_APPLE_DEVICE,
    emulator: LEGACY_UNSUPPORTED,
    device: LEGACY_UNSUPPORTED,
  },
} satisfies Record<AppleOS, Record<DeviceInfo['kind'], LegacyLifecycleCell>>;

const APPLE_LEAF_TARGETS = {
  ios: 'mobile',
  ipados: 'mobile',
  tvos: 'tv',
  macos: 'desktop',
  visionos: 'mobile',
  watchos: 'mobile',
} satisfies Record<AppleOS, NonNullable<DeviceInfo['target']>>;

const appleLifecycleDenominator = (
  Object.entries(LEGACY_APPLE_LIFECYCLE_CELLS) as Array<
    [AppleOS, Record<DeviceInfo['kind'], LegacyLifecycleCell>]
  >
).flatMap(([appleOs, cells]) =>
  (Object.entries(cells) as Array<[DeviceInfo['kind'], LegacyLifecycleCell]>).map(
    ([kind, legacy]) => ({
      name: `${appleOs} ${kind}`,
      device: appleDevice({
        appleOs,
        id: `apple-${appleOs}-${kind}`,
        kind,
        target: APPLE_LEAF_TARGETS[appleOs],
      }),
      legacy,
    }),
  ),
);

function expectLegacyLifecycleCell(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  legacy: LegacyLifecycleCell,
): void {
  expectLegacyLifecycleFactCell(binding.facts, legacy);
  const operations = [
    ['openTarget', ['resolveOpenTarget', 'prepareApplicationOpen', 'openApplication']],
    ['prepareAppleRunner', ['prepareAppleRunner']],
    ['closeTarget', ['closeApplication', 'finalizeApplicationClose']],
    ['runtimeHints', ['applyRuntimeHints', 'clearRuntimeHints']],
    ['portReverse', ['configureProviderPortReverse']],
  ] as const;
  for (const [facet, names] of operations) {
    for (const name of names) {
      if (legacy[facet]) {
        expect(binding.operations[name]).toBeTypeOf('function');
      } else {
        expect(binding.operations[name]).toBeUndefined();
      }
    }
  }
}

test.each(appleLifecycleDenominator)(
  'publishes independent lifecycle facts for every Apple $name descriptor/dispatch cell',
  async ({ device, legacy }) => {
    const runtime = createApplePlatformRuntime(platformRuntimeHostFixture());
    expectLegacyLifecycleFactCell(await runtime.inspectFacts(device), legacy);
    expectLegacyLifecycleCell(
      await runtime.bind({
        device,
        intent: { kind: 'ordinary' },
        scope: {
          signal: new AbortController().signal,
          diagnostics: { emit: () => {} },
          progress: { report: () => {} },
        },
      }),
      legacy,
    );
  },
);

function expectLegacyLifecycleFactCell(
  facts: RuntimeFacts<PlatformRuntimeOperations>,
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
      expect(facts.operations[name].available).toBe(legacy[facet]);
    }
  }
  const snapshotAvailable =
    facts.device.appleOs === 'watchos'
      ? facts.device.kind === 'simulator'
      : facts.device.kind === 'simulator' || facts.device.kind === 'device';
  expect(facts.operations.captureSnapshot.available).toBe(snapshotAvailable);
  expect(facts.operations.readTextAtPoint.available).toBe(snapshotAvailable);
}

// The macOS non-app surface branch calls `captureSurface` directly instead of going through
// `bindSnapshotInteractor`, so the shared composition does NOT cover it. If this branch drops the
// per-capture signal, desktop-surface captures silently ignore a wait's poll deadline while every
// other family honours it.
test('the macOS surface branch composes the per-capture signal with the binding signal', async () => {
  const host = platformRuntimeHostFixture();
  const captureSurface = vi.fn<SnapshotRuntimeHost['captureSurface']>(async () => ({
    backend: 'macos-helper' as const,
    producer: 'macos-helper' as const,
    nodes: [],
    truncated: false,
  }));
  const binding = await createApplePlatformRuntime({
    ...host,
    localInteractors: { resolve: vi.fn(async () => ({}) as never) },
    snapshot: { captureSurface, presentIosAcquisition },
  }).bind({
    device: leaves.macos,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });

  const poll = new AbortController();
  await binding.operations.captureSnapshot?.({
    options: { surface: 'desktop', appBundleId: 'com.example.app' },
    signal: poll.signal,
  });

  const passed = captureSurface.mock.calls[0]?.[2] as AbortSignal;
  expect(passed.aborted).toBe(false);
  poll.abort(new DOMException('Wait deadline exceeded', 'TimeoutError'));
  expect(passed.aborted).toBe(true);
});
