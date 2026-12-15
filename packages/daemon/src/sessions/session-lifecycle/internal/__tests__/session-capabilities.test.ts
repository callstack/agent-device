import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi } from 'vitest';
import path from 'node:path';

import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  LINUX_DEVICE,
  mkdtempForTestSync,
  unavailableDeploymentSnapshotAndShutdownOperationFacts,
  WEB_DESKTOP_DEVICE,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import {
  makeAndroidSession,
  makeSession,
} from '../../../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../../../__tests__/support/store-factory.ts';
import { withTestDeviceInventoryProvider as withTargetDeviceResolutionScope } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { applicationLifecycleOperationFacts } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  type DeviceBinding,
  type RuntimeOperationFact,
  type RuntimeProviderMode,
  localRuntimeOwner,
  narrowDeviceBinding,
  providerRuntimeOwner,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import { screenshotRuntimeOperationFacts } from '@agent-device/contracts/screenshot-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../../core/request-runtime-binding.ts';
import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

/** The system leaves this owner refuses: the retired fallback listed them unconditionally. */
const ANDROID_REFUSED_SYSTEM_COMMANDS = ['clipboard', 'alert', 'settings', 'app-switcher'];

function assertAndroidCapabilityHonesty(availableCommands: unknown): void {
  for (const command of ANDROID_REFUSED_SYSTEM_COMMANDS) {
    expect(availableCommands).not.toContain(command);
  }
  expect(availableCommands).toContain(PUBLIC_COMMANDS.open);
  expect(availableCommands).toContain(PUBLIC_COMMANDS.close);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.prepare);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.viewport);
}

/** The one interaction-capable Android owner both projection tests below read. */
async function projectAndroidCapabilities(
  sessionName: string,
  options: Pick<AdmissionRuntimeOptions, 'clipboardReadAvailable' | 'clipboardWriteAvailable'> = {},
) {
  const sessionStore = makeSessionStore('agent-device-capabilities-');
  sessionStore.publish(sessionName, makeAndroidSession(sessionName));
  const runtime = createAdmissionRuntime({
    appLogAvailable: true,
    ensureReadyAvailable: true,
    networkAvailable: true,
    appsAvailable: true,
    perfAvailable: true,
    interactionAvailable: true,
    ...options,
    providerMode: 'local',
  });
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: PUBLIC_COMMANDS.capabilities,
      positionals: [],
      flags: {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: async () => ({ ok: true, data: {} }),
  });
  expect(response?.ok).toBe(true);
  const data = response?.ok ? response.data : undefined;
  return {
    runtime,
    device: data?.device,
    availableCommands: data?.availableCommands,
    targetReadiness: data?.targetReadiness,
    clipboardActions: data?.clipboardActions,
  };
}

test('capabilities reports supported commands for the selected session device', async () => {
  const { runtime, device, availableCommands } =
    await projectAndroidCapabilities('android-capabilities');

  expect(device).toMatchObject({ platform: 'android', kind: 'emulator' });
  // R63: every one of these comes from a declared use this owner's facts admit — the
  // `interactionAvailable` cells are what put `snapshot`, `press`, `fill` and `gesture` in the
  // list, and dropping them drops the commands (proved by the stopped-AVD case below).
  // `react-native` rides the same admitted `tapPoint`, so it is listed here too.
  expect(availableCommands).toEqual(
    expect.arrayContaining([
      'open',
      'screenshot',
      'snapshot',
      'appstate',
      'press',
      'fill',
      'network',
      PUBLIC_COMMANDS.apps,
      'perf',
      PUBLIC_COMMANDS.logs,
      PUBLIC_COMMANDS.gesture,
      PUBLIC_COMMANDS.reactNative,
    ]),
  );
  expect(runtime.inspections).toHaveLength(1);
  // ADR 0019 §6: `capabilities` is a `none` descriptor, so the projection binds no device — one
  // side-effect-free inspection answers every command, `logs`/`network`/`record` included.
  expect(runtime.uses).toEqual([]);
});

test('capabilities omits the commands this Android owner does not admit', async () => {
  const { availableCommands } = await projectAndroidCapabilities('android-capabilities-honesty');

  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.capabilities);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.devices);
  assertAndroidCapabilityHonesty(availableCommands);
});

test('capabilities excludes logs from an unavailable provider-mode XCTest runtime fact', async () => {
  const sessionName = 'provider-xctest-capabilities';
  const sessionStore = makeSessionStore('agent-device-capabilities-provider-xctest-');
  sessionStore.publish(sessionName, {
    name: sessionName,
    device: {
      platform: 'apple',
      appleOs: 'ios',
      id: 'provider-ios-device',
      name: 'Provider iPhone',
      kind: 'device',
      iosPhysicalDeviceBackend: 'xctest',
    },
    createdAt: Date.now(),
    actions: [],
  });
  const runtime = createAdmissionRuntime({
    appLogAvailable: false,
    networkAvailable: true,
    appsAvailable: false,
    providerMode: 'provider-runtime',
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: PUBLIC_COMMANDS.capabilities,
      positionals: [],
      flags: {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: async () => ({ ok: true, data: {} }),
  });

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  const availableCommands = response.data?.availableCommands;
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.logs);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.apps);
  expect(availableCommands).toContain(PUBLIC_COMMANDS.network);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.open);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.close);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.prepare);
  expect(availableCommands).not.toContain(PUBLIC_COMMANDS.shutdown);
  expect(runtime.inspections).toHaveLength(1);
  // ADR 0019 §6: `capabilities` is a `none` descriptor, so the projection binds no device — one
  // side-effect-free inspection answers every command, `logs`/`network`/`record` included.
  expect(runtime.uses).toEqual([]);
});

test('capabilities excludes network when the runtime fact is unavailable', async () => {
  const sessionName = 'android-capabilities-no-network';
  const sessionStore = makeSessionStore('agent-device-capabilities-no-network-');
  sessionStore.publish(sessionName, makeAndroidSession(sessionName));
  const runtime = createAdmissionRuntime({
    appLogAvailable: true,
    networkAvailable: false,
    appsAvailable: false,
    providerMode: 'local',
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: PUBLIC_COMMANDS.capabilities,
      positionals: [],
      flags: {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: async () => ({ ok: true, data: {} }),
  });

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  expect(response.data?.availableCommands).toContain(PUBLIC_COMMANDS.logs);
  expect(response.data?.availableCommands).not.toContain(PUBLIC_COMMANDS.network);
});

test('capabilities includes apps for the available HarmonyOS runtime fact', async () => {
  const sessionName = 'harmony-capabilities';
  const sessionStore = makeSessionStore('agent-device-capabilities-harmony-');
  const harmonyDevice = {
    platform: 'harmonyos',
    id: 'harmony-capabilities',
    name: 'HarmonyOS device',
    kind: 'device',
    target: 'mobile',
    booted: true,
  } as const;
  sessionStore.publish(sessionName, makeSession(sessionName, { device: harmonyDevice }));
  const runtime = createAdmissionRuntime({
    appLogAvailable: true,
    networkAvailable: false,
    appsAvailable: true,
    providerMode: 'local',
  });

  const response = await withTargetDeviceResolutionScope(
    async (request) => (request.platform === 'harmonyos' ? [harmonyDevice] : []),
    async () =>
      await handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: daemonPlatformServicesFixture(),
        req: {
          token: 't',
          session: sessionName,
          command: PUBLIC_COMMANDS.capabilities,
          positionals: [],
          flags: {},
        },
        sessionName,
        logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
        sessionStore,
        bindDevice: runtime.bindDevice,
        inspectFacts: runtime.inspectFacts,
        invoke: async () => ({ ok: true, data: {} }),
      }),
  );

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  expect(response.data?.availableCommands).toContain(PUBLIC_COMMANDS.apps);
  expect(runtime.inspectFacts).toHaveBeenCalledOnce();
});

const APPS_UNAVAILABLE_CAPABILITY_CASES = [
  { label: 'Linux', device: LINUX_DEVICE, providerMode: 'local' },
  { label: 'Web', device: WEB_DESKTOP_DEVICE, providerMode: 'local' },
  {
    label: 'watchOS',
    device: {
      platform: 'apple',
      appleOs: 'watchos',
      id: 'watchos-capabilities',
      name: 'Apple Watch',
      kind: 'device',
      target: 'mobile',
    } satisfies DeviceInfo,
    providerMode: 'local',
  },
  {
    label: 'XCTest physical iOS',
    device: {
      platform: 'apple',
      appleOs: 'ios',
      id: 'xctest-capabilities',
      name: 'XCTest iPhone',
      kind: 'device',
      iosPhysicalDeviceBackend: 'xctest',
    } satisfies DeviceInfo,
    providerMode: 'provider-runtime',
  },
  {
    label: 'WebDriver',
    device: {
      ...WEB_DESKTOP_DEVICE,
      id: 'webdriver-capabilities',
      name: 'WebDriver browser',
    } satisfies DeviceInfo,
    providerMode: 'provider-runtime',
  },
] as const satisfies ReadonlyArray<{
  label: string;
  device: DeviceInfo;
  providerMode: RuntimeProviderMode;
}>;

test.each(APPS_UNAVAILABLE_CAPABILITY_CASES)(
  'capabilities omits apps when $label runtime facts deny the operation',
  async ({ label, device, providerMode }) => {
    const sessionName = `capabilities-${label.toLowerCase().replaceAll(' ', '-')}`;
    const sessionStore = makeSessionStore(`agent-device-capabilities-${label}-`);
    sessionStore.publish(sessionName, makeSession(sessionName, { device }));
    const runtime = createAdmissionRuntime({
      appLogAvailable: false,
      networkAvailable: false,
      appsAvailable: false,
      providerMode,
    });

    const response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: sessionName,
        command: PUBLIC_COMMANDS.capabilities,
        positionals: [],
        flags: {},
      },
      sessionName,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      sessionStore,
      bindDevice: runtime.bindDevice,
      inspectFacts: runtime.inspectFacts,
      invoke: async () => ({ ok: true, data: {} }),
    });

    expect(response?.ok).toBe(true);
    if (!response?.ok) return;
    expect(response.data?.availableCommands).not.toContain(PUBLIC_COMMANDS.apps);
    expect(runtime.inspectFacts).toHaveBeenCalledOnce();
  },
);

test('capabilities excludes appstate when its runtime fact is unavailable', async () => {
  const sessionName = 'android-capabilities-no-appstate';
  const sessionStore = makeSessionStore('agent-device-capabilities-no-appstate-');
  sessionStore.publish(sessionName, makeAndroidSession(sessionName));
  const runtime = createAdmissionRuntime({
    appLogAvailable: true,
    appStateAvailable: false,
    networkAvailable: true,
    providerMode: 'local',
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: PUBLIC_COMMANDS.capabilities,
      positionals: [],
      flags: {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    bindDevice: runtime.bindDevice,
    inspectFacts: runtime.inspectFacts,
    invoke: async () => ({ ok: true, data: {} }),
  });

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  expect(response.data?.availableCommands).not.toContain(PUBLIC_COMMANDS.appState);
});

test('capabilities excludes appstate when its readiness fact is unavailable', async () => {
  const sessionName = 'android-capabilities-no-readiness';
  const sessionStore = makeSessionStore('agent-device-capabilities-no-readiness-');
  sessionStore.publish(sessionName, makeAndroidSession(sessionName));
  const runtime = createAdmissionRuntime({
    appLogAvailable: true,
    appStateAvailable: true,
    ensureReadyAvailable: false,
    networkAvailable: true,
    providerMode: 'local',
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: PUBLIC_COMMANDS.capabilities,
      positionals: [],
      flags: {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    bindDevice: runtime.bindDevice,
    inspectFacts: runtime.inspectFacts,
    invoke: async () => ({ ok: true, data: {} }),
  });

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  expect(response.data?.availableCommands).not.toContain(PUBLIC_COMMANDS.appState);
});

test.each([
  [
    'iOS',
    {
      platform: 'apple' as const,
      appleOs: 'ios' as const,
      id: 'ios-capabilities',
      name: 'iPhone',
      kind: 'simulator' as const,
      target: 'mobile' as const,
      booted: true,
    },
  ],
  [
    'macOS',
    {
      platform: 'apple' as const,
      appleOs: 'macos' as const,
      id: 'macos-capabilities',
      name: 'Mac',
      kind: 'device' as const,
      target: 'desktop' as const,
      booted: true,
    },
  ],
])(
  'capabilities preserves session-owned appstate for an active %s session',
  async (_name, device) => {
    const sessionName = device.id + '-session';
    const sessionStore = makeSessionStore('agent-device-capabilities-' + device.id + '-');
    sessionStore.publish(sessionName, {
      name: sessionName,
      device,
      createdAt: Date.now(),
      actions: [],
      appName: 'Settings',
      appBundleId: 'com.example.settings',
    });
    // The projection still reads one sessionless snapshot, because open/close/prepare/runtime
    // availability is a runtime fact. What the session owns is the appstate answer itself, so a
    // snapshot that reports appstate unavailable must not remove the command. The provider mode
    // matters: it reports no live read for this device, not that the owner has no live session.
    const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(
      async (inspected: DeviceInfo) =>
        createAdmissionBinding(inspected, {
          appLogAvailable: false,
          appStateAvailable: false,
          networkAvailable: false,
          providerMode: 'provider-runtime',
        }).facts,
    );

    const response = await withTargetDeviceResolutionScope(
      async () => [device],
      async () =>
        await handleSessionCommands({
          host: createTestHostEnvironment(),
          createCommandSurface: fakeCreateCommandSurface,
          platformServices: daemonPlatformServicesFixture(),
          req: {
            token: 't',
            session: sessionName,
            command: PUBLIC_COMMANDS.capabilities,
            positionals: [],
            flags: {},
          },
          sessionName,
          logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
          sessionStore,
          inspectFacts,
          invoke: async () => ({ ok: true, data: {} }),
        }),
    );

    expect(response?.ok).toBe(true);
    if (!response?.ok) return;
    expect(response.data?.availableCommands).toContain(PUBLIC_COMMANDS.appState);
    expect(inspectFacts).toHaveBeenCalledTimes(1);
  },
);

const ownerWithNoLiveSession: InspectDeviceRuntimeFacts = async (inspected: DeviceInfo) => {
  const { facts } = createAdmissionBinding(inspected, {
    appLogAvailable: false,
    networkAvailable: false,
    providerMode: 'provider-runtime',
  });
  return {
    ...facts,
    operations: {
      ...facts.operations,
      ensureReady: { available: false, reason: 'owner-capability-missing' },
      appState: { available: false, reason: 'owner-capability-missing' },
    },
  };
};

const ownerThatCannotBeInspected: InspectDeviceRuntimeFacts = async () => {
  throw new Error('provider facts unavailable');
};

test.each([
  ['holds no live session', ownerWithNoLiveSession],
  ['cannot be inspected', ownerThatCannotBeInspected],
])('capabilities drops session-owned appstate when the owner %s', async (_label, inspectFacts) => {
  const device: DeviceInfo = {
    platform: 'apple',
    appleOs: 'ios',
    id: 'limrun-gone',
    name: 'Limrun iPhone',
    kind: 'simulator',
    target: 'mobile',
    booted: true,
  };
  const sessionName = 'limrun-gone-session';
  const sessionStore = makeSessionStore('agent-device-capabilities-limrun-gone-');
  sessionStore.publish(sessionName, {
    name: sessionName,
    device,
    createdAt: Date.now(),
    actions: [],
    appName: 'Settings',
    appBundleId: 'com.example.settings',
  });
  const response = await withTargetDeviceResolutionScope(
    async () => [device],
    async () =>
      await handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: daemonPlatformServicesFixture(),
        req: {
          token: 't',
          session: sessionName,
          command: PUBLIC_COMMANDS.capabilities,
          positionals: [],
          flags: {},
        },
        sessionName,
        logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
        sessionStore,
        inspectFacts,
        invoke: async () => ({ ok: true, data: {} }),
      }),
  );

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  expect(response.data?.availableCommands).not.toContain(PUBLIC_COMMANDS.appState);
});

test('capabilities accepts a stopped Android AVD placeholder for explicit platform discovery', async () => {
  const stoppedAvd: DeviceInfo = {
    platform: 'android',
    id: 'Pixel_8_API_35',
    name: 'Pixel 8 API 35',
    kind: 'emulator',
    booted: false,
  };
  const sessionStore = makeSessionStore('agent-device-capabilities-stopped-avd-');

  const response = await withTargetDeviceResolutionScope(
    async (request) => (request.platform === 'android' ? [stoppedAvd] : []),
    async () =>
      await handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: daemonPlatformServicesFixture(),
        req: {
          token: 't',
          session: 'default',
          command: PUBLIC_COMMANDS.capabilities,
          positionals: [],
          flags: { platform: 'android' },
        },
        sessionName: 'default',
        logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
        sessionStore,
        invoke: async () => ({ ok: true, data: {} }),
      }),
  );

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;

  expect(response.data?.device).toMatchObject({
    platform: 'android',
    id: 'Pixel_8_API_35',
    kind: 'emulator',
    booted: false,
  });
  // R63: the projection reads each migrated command's declared uses, so a STOPPED AVD no longer
  // advertises the interaction commands it cannot run. `open`/`screenshot` stay because the
  // Android owner admits them on a placeholder (it boots the AVD first); `snapshot`, `press` and
  // `fill` need a live adb connection this device does not have. Before this unit the projection
  // read "no capability bucket" as "supported everywhere" and listed all three.
  expect(response.data?.availableCommands).toEqual(
    expect.arrayContaining(['open', 'screenshot', PUBLIC_COMMANDS.shutdown]),
  );
  for (const command of ['snapshot', 'press', 'fill']) {
    expect(response.data?.availableCommands).not.toContain(command);
  }
});

function createAdmissionRuntime(options: AdmissionRuntimeOptions) {
  const uses: Array<{
    required: readonly string[];
    preferred: readonly string[];
    conditional?: readonly string[];
  }> = [];
  const inspections: DeviceInfo[] = [];
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async (device: DeviceInfo) => {
    inspections.push(device);
    return createAdmissionBinding(device, options).facts;
  });
  const bindDevice: BindDeviceRuntime = async (device, use) => {
    uses.push({
      required: [...use.required],
      preferred: [...use.preferred],
      ...(use.conditional === undefined ? {} : { conditional: [...use.conditional] }),
    });
    return narrowDeviceBinding(createAdmissionBinding(device, options), use);
  };
  return { bindDevice, inspectFacts, inspections, uses };
}

type AdmissionRuntimeOptions = Readonly<{
  appLogAvailable: boolean;
  appStateAvailable?: boolean;
  ensureReadyAvailable?: boolean;
  networkAvailable: boolean;
  appsAvailable?: boolean;
  /** `perf` is admitted only when the selected runtime owner declares its operation facts. */
  perfAvailable?: boolean;
  /** `screenshot` is fact-owned since R39; the projection reads this cell, not a bucket. */
  screenshotAvailable?: boolean;
  /**
   * R63 made the projection read every migrated command's declared uses, so a fixture that leaves
   * the interaction cells unavailable now correctly answers that `snapshot`, `press`, `fill` and
   * `gesture` are NOT available — where the retired fallback used to list all four unconditionally.
   * Opt in to model an owner that can actually drive them.
   */
  interactionAvailable?: boolean;
  /**
   * The `clipboard` legs, set independently: on Android the read rides the test IME and the write
   * the shell command (#2685), so a fixture models each combination a real owner can present.
   */
  clipboardReadAvailable?: boolean;
  clipboardWriteAvailable?: boolean;
  providerMode: RuntimeProviderMode;
}>;

function createAdmissionBinding(
  device: DeviceInfo,
  options: AdmissionRuntimeOptions,
): DeviceBinding<PlatformRuntimeOperations> {
  const unavailable = unavailableOperationFact(options.providerMode);
  const appsFact = appsOperationFact(options);
  const lifecycleAvailable = admissionLifecycleAvailable(device, options.providerMode);
  return {
    device,
    owner: createAdmissionOwner(device, options.providerMode),
    facts: createAdmissionFacts(device, options, unavailable, appsFact, lifecycleAvailable),
    operations: createAdmissionOperations(options, lifecycleAvailable),
    [Symbol.asyncDispose]: async () => {},
  };
}

function admissionLifecycleAvailable(
  device: DeviceInfo,
  providerMode: RuntimeProviderMode,
): boolean {
  return providerMode === 'local' && device.platform === 'android';
}

function createAdmissionOwner(device: DeviceInfo, providerMode: RuntimeProviderMode) {
  return providerMode === 'provider-runtime'
    ? providerRuntimeOwner('test', 'capabilities')
    : localRuntimeOwner(device.platform);
}

function createAdmissionFacts(
  device: DeviceInfo,
  options: AdmissionRuntimeOptions,
  unavailable: ReturnType<typeof unavailableOperationFact>,
  appsFact: ReturnType<typeof appsOperationFact>,
  lifecycleAvailable: boolean,
) {
  return {
    device: {
      family: device.platform,
      ...(device.appleOs === undefined ? {} : { appleOs: device.appleOs }),
      kind: device.kind,
      ...(device.target === undefined ? {} : { target: device.target }),
      ...(device.iosPhysicalDeviceBackend === undefined
        ? {}
        : { iosPhysicalDeviceBackend: device.iosPhysicalDeviceBackend }),
      providerMode: options.providerMode,
    },
    operations: createAdmissionOperationFacts(options, unavailable, appsFact, lifecycleAvailable),
  };
}

function createAdmissionOperationFacts(
  options: AdmissionRuntimeOptions,
  unavailable: ReturnType<typeof unavailableOperationFact>,
  appsFact: ReturnType<typeof appsOperationFact>,
  lifecycleAvailable: boolean,
) {
  const interaction = options.interactionAvailable ? ({ available: true } as const) : unavailable;
  const perf = optionalOperationFact(options.perfAvailable, unavailable);
  return {
    ...unavailableDeploymentSnapshotAndShutdownOperationFacts,
    ...screenshotRuntimeOperationFacts({
      capture: options.screenshotAvailable === false ? unavailable : { available: true as const },
    }),
    captureSnapshot: interaction,
    tapPoint: interaction,
    fillPoint: interaction,
    performGesturePlan: interaction,
    ...perfRuntimeOperationFacts({
      frames: perf,
      memorySample: perf,
      memorySnapshot: perf,
      nativeCapture: perf,
      profileReport: perf,
    }),
    appLogInspect: options.appLogAvailable ? { available: true as const } : unavailable,
    appLogDoctor: unavailable,
    appLogStart: unavailable,
    appLogReattach: unavailable,
    appLogCleanup: unavailable,
    appState:
      (options.appStateAvailable ?? options.appLogAvailable)
        ? { available: true as const }
        : unavailable,
    networkDump: options.networkAvailable ? { available: true as const } : unavailable,
    screenRecordingStart: unavailable,
    screenRecordingReattach: unavailable,
    screenRecordingCleanup: unavailable,
    readClipboard: optionalOperationFact(options.clipboardReadAvailable, unavailable),
    writeClipboard: optionalOperationFact(options.clipboardWriteAvailable, unavailable),
    ensureReady:
      options.ensureReadyAvailable === undefined
        ? appsFact
        : options.ensureReadyAvailable
          ? { available: true as const }
          : unavailable,
    bootTarget: unavailable,
    bootTargetHeadless: unavailable,
    listApps: appsFact,
    ...admissionLifecycleFacts(lifecycleAvailable, unavailable),
  };
}

function optionalOperationFact(
  admitted: boolean | undefined,
  unavailable: RuntimeOperationFact,
): RuntimeOperationFact {
  return admitted ? { available: true } : unavailable;
}

function createAdmissionOperations(options: AdmissionRuntimeOptions, lifecycleAvailable: boolean) {
  return {
    ...(options.appLogAvailable ? { appLogInspect: inspectAndroidAppLog } : {}),
    ...(options.networkAvailable ? { networkDump: dumpEmptyAndroidNetwork } : {}),
    ...(lifecycleAvailable ? lifecycleOperations : {}),
  };
}

function admissionLifecycleFacts(lifecycleAvailable: boolean, unavailable: RuntimeOperationFact) {
  const lifecycleFact = lifecycleAvailable ? ({ available: true } as const) : unavailable;
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: lifecycleFact,
    prepareApplicationOpen: lifecycleFact,
    openApplication: lifecycleFact,
    applyRuntimeHints: lifecycleFact,
    clearRuntimeHints: lifecycleFact,
    closeApplication: lifecycleFact,
    finalizeApplicationClose: lifecycleFact,
    prepareAppleRunner: unavailable,
    configureProviderPortReverse: unavailable,
  });
}

const lifecycleOperations = {
  resolveOpenTarget: async () => ({}),
  prepareApplicationOpen: async () => {},
  openApplication: async () => ({ timing: {} }),
  applyRuntimeHints: async () => {},
  clearRuntimeHints: async () => {},
  closeApplication: async () => {},
  finalizeApplicationClose: async () => {},
};

function unavailableOperationFact(providerMode: RuntimeProviderMode) {
  return {
    available: false as const,
    reason:
      providerMode === 'provider-runtime'
        ? ('unsupported-provider-mode' as const)
        : ('owner-capability-missing' as const),
  };
}

function appsOperationFact(options: AdmissionRuntimeOptions) {
  return options.appsAvailable
    ? ({ available: true } as const)
    : unavailableOperationFact(options.providerMode);
}

const inspectAndroidAppLog: PlatformRuntimeOperations['appLogInspect'] = async () => ({
  backend: 'android',
});

const dumpEmptyAndroidNetwork: PlatformRuntimeOperations['networkDump'] = async (input) => ({
  source: 'app-log',
  backend: 'android',
  dump: {
    path: '/tmp/app.log',
    exists: false,
    scannedLines: 0,
    matchedLines: 0,
    entries: [],
    include: input.include,
    limits: {
      maxEntries: input.maxEntries,
      maxPayloadChars: input.maxPayloadChars,
      maxScanLines: input.maxScanLines,
    },
  },
  notes: [],
});

test('Android advertises the bounded press geometry guard to consuming harnesses', async () => {
  const { targetReadiness } = await projectAndroidCapabilities('android-target-readiness');
  expect(targetReadiness).toEqual({ press: 'bounded-geometry' });
});

// #2685: on Android the clipboard halves ride independent routes, so `clipboard` staying in the
// list says nothing about which leg runs. Every read/write combination gets its own projection:
// the command is listed when either leg admits, and the keys name the admitted legs.
test.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
] as const)(
  'capabilities names the admitted clipboard legs for read=%s write=%s',
  async (readAvailable, writeAvailable) => {
    const { availableCommands, clipboardActions } = await projectAndroidCapabilities(
      `android-clipboard-${String(readAvailable)}-${String(writeAvailable)}`,
      {
        clipboardReadAvailable: readAvailable,
        clipboardWriteAvailable: writeAvailable,
      },
    );
    const listed = readAvailable || writeAvailable;
    expect(availableCommands).toEqual(
      expect.arrayContaining(listed ? ['clipboard'] : []),
    );
    if (!listed) expect(availableCommands).not.toContain('clipboard');
    expect(clipboardActions).toEqual(
      listed ? { read: readAvailable, write: writeAvailable } : undefined,
    );
  },
);
