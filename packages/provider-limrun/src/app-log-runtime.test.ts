import { narrowDeviceBinding, type DeviceBinding } from '@agent-device/contracts/platform-runtime';
import {
  appStateUse,
  appsRuntimeUse,
  bootTargetUse,
  type PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { expect, test, vi } from 'vitest';
import { createProviderAppLogEnvelope } from '@agent-device/capture-kit/provider-app-log';
import { limrunAppLogDescriptorCodec } from './app-log-descriptor.ts';
import {
  limrunIosSimulator as device,
  limrunOwnerOptions,
  limrunScope as scope,
  unusedLimrunHost as unusedHost,
} from './app-log-runtime.fixtures.ts';
import { createLimrunPlatformRuntimeOwner } from './app-log-runtime.ts';
import { testIosRunner } from './ios-runner.fixtures.ts';
import { harEntry } from './network-dump.fixtures.ts';

test('bindings for one Limrun runner pass the same host snapshot presenter', async () => {
  const host = unusedHost();
  const bind = vi.fn(testIosRunner.bindRunnerOperations);
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      host,
      getIosRunner: () => ({ ...testIosRunner, bindRunnerOperations: bind }),
    }),
  );
  await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
  await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
  expect(bind).toHaveBeenCalledTimes(2);
  expect(bind.mock.calls[0]?.[0].snapshot.present).toBe(host.snapshot.presentIosAcquisition);
  expect(bind.mock.calls[1]?.[0].snapshot.present).toBe(host.snapshot.presentIosAcquisition);
});

test('rejects a cross-platform durable descriptor before provider reconnection', async () => {
  const reconnect = vi.fn(async () => ({ status: 'missing' as const }));
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      reconnect,
    }),
  );
  const binding = await owner.bind({
    device,
    intent: { kind: 'ordinary' },
    scope,
  });
  expect(binding.facts.device.providerMode).toBe('provider-runtime');
  const envelope = createProviderAppLogEnvelope({
    provider: 'Limrun',
    codec: limrunAppLogDescriptorCodec,
    sessionId: 'session',
    device,
    owner: owner.owner,
    fence: { token: 'fence', generation: 1 },
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'android',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/one/app.log',
    },
  });
  await expect(binding.operations.appLogReattach?.({ envelope })).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'descriptor-invalid',
  });
  await expect(binding.operations.appLogCleanup?.({ envelope })).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'ownership-fence-lost',
  });
  expect(reconnect).not.toHaveBeenCalled();
});

test('rejects cross-session paths before reconnecting or opening a provider reader', async () => {
  const reconnect = vi.fn(async () => ({ status: 'missing' as const }));
  const openCurrent = vi.fn(async () => undefined);
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      openCurrent,
      reconnect,
    }),
  );
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
  const envelope = createProviderAppLogEnvelope({
    provider: 'Limrun',
    codec: limrunAppLogDescriptorCodec,
    sessionId: 'one',
    device,
    owner: owner.owner,
    fence: { token: 'fence', generation: 1 },
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'ios',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/two/app.log',
    },
  });

  await expect(binding.operations.appLogReattach?.({ envelope })).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'descriptor-invalid',
  });
  await expect(
    binding.operations.appLogStart?.({
      sessionId: 'one',
      lifetimeId: 'lifetime-1',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/two/app.log',
      fence: { token: 'fence', generation: 1 },
    }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(reconnect).not.toHaveBeenCalled();
  expect(openCurrent).not.toHaveBeenCalled();
});

test('keeps exact-owner app-log recovery available without a process-local session', async () => {
  const openCurrent = vi.fn(async () => undefined);
  const reconnect = vi.fn(async () => ({ status: 'missing' as const }));
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      hasLiveSession: () => false,
      openCurrent,
      reconnect,
    }),
  );
  const binding = await owner.bind({
    device,
    intent: {
      kind: 'exact-owner',
      owner: owner.owner,
      fence: { token: 'fence', generation: 1 },
    },
    scope,
  });
  const envelope = createProviderAppLogEnvelope({
    provider: 'Limrun',
    codec: limrunAppLogDescriptorCodec,
    sessionId: 'session',
    device,
    owner: owner.owner,
    fence: { token: 'fence', generation: 1 },
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'ios',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/session/app.log',
    },
  });

  expect(binding.operations.appLogReattach).toEqual(expect.any(Function));
  expect(binding.operations.appState).toBeUndefined();
  expect(binding.operations.ensureReady).toBeUndefined();
  expect(binding.operations.listApps).toBeUndefined();
  expect(binding.facts.operations.appLogInspect).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(binding.facts.operations.appLogReattach).toEqual({ available: true });
  expect(binding.facts.operations.appLogCleanup).toEqual({ available: true });
  expect(binding.facts.operations.appState).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(binding.facts.operations.ensureReady).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(binding.facts.operations.listApps).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(() => narrowDeviceBinding(binding, appStateUse)).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_OPERATION' }),
  );
  expect(() => narrowDeviceBinding(binding, bootTargetUse)).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_OPERATION' }),
  );
  expect(() => narrowDeviceBinding(binding, appsRuntimeUse)).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_OPERATION' }),
  );
  await expect(binding.operations.appLogReattach?.({ envelope })).resolves.toEqual({
    status: 'missing',
  });
  await expect(binding.operations.appLogCleanup?.({ envelope })).resolves.toEqual({
    status: 'cleaned',
  });
  expect(openCurrent).not.toHaveBeenCalled();
  expect(reconnect).toHaveBeenCalledOnce();
});

test.each([
  {
    name: 'HarmonyOS device carrying an Android-shaped Limrun id',
    device: {
      ...device,
      platform: 'harmonyos' as const,
      appleOs: undefined,
      id: 'limrun:android:lease-a',
      kind: 'device' as const,
    },
  },
  {
    name: 'non-iOS Apple leaf',
    device: { ...device, appleOs: 'macos' as const, target: 'desktop' as const },
  },
  {
    name: 'physical Apple kind',
    device: { ...device, kind: 'device' as const },
  },
])('rejects exact binding for an impossible Limrun $name', async ({ device: invalidDevice }) => {
  const reconnect = vi.fn(async () => ({ status: 'missing' as const }));
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      reconnect,
    }),
  );

  await expect(
    owner.bind({
      device: invalidDevice,
      intent: {
        kind: 'exact-owner',
        owner: owner.owner,
        fence: { token: 'fence', generation: 1 },
      },
      scope,
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
  expect(reconnect).not.toHaveBeenCalled();
});

test('serves provider-owned network from the canonical session app log without local recovery', async () => {
  const commandRun = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  const base = unusedHost();
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      host: {
        ...base,
        commands: { ...base.commands, run: commandRun },
        appLogs: {
          ...base.appLogs,
          readRecent: async () => ({
            path: '/sessions/session/app.log',
            exists: true,
            text: '2026-08-10T10:00:00Z GET https://limrun.example.test status=200\n',
            skippedLines: 0,
          }),
        },
      },
    }),
  );
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
  await expect(
    binding.operations.networkDump?.({
      sessionId: 'session',
      lifetimeId: 'lifetime-1',
      maxEntries: 25,
      include: 'summary',
      maxPayloadChars: 2048,
      maxScanLines: 4000,
    }),
  ).resolves.toMatchObject({
    source: 'app-log',
    backend: 'ios-simulator',
    dump: { entries: [{ url: 'https://limrun.example.test' }] },
  });
  expect(commandRun).not.toHaveBeenCalled();
});

const ANDROID_APP_STATE = { package: 'com.example.app', activity: '.MainActivity' };

test.each([
  ['iOS simulator', device],
  [
    'Android emulator',
    {
      platform: 'android' as const,
      id: 'limrun:android:lease-a',
      name: 'Limrun Android',
      kind: 'emulator' as const,
      target: 'mobile' as const,
      booted: true,
    },
  ],
])('classifies the direct Limrun %s runtime denominator', async (_name, runtimeDevice) => {
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      getInteractor: () => ({}) as never,
      getAppState: async () => (runtimeDevice.platform === 'android' ? ANDROID_APP_STATE : {}),
    }),
  );
  const binding = await owner.bind({ device: runtimeDevice, intent: { kind: 'ordinary' }, scope });
  expect(binding.facts.device.providerMode).toBe('provider-runtime');
  expect(binding.facts.operations.appState.available).toBe(true);
  expect(binding.facts.operations.networkDump).toEqual({ available: true });
  expect(binding.facts.operations.ensureReady).toEqual({ available: true });
  expect(binding.facts.operations.bootTarget).toEqual({ available: true });
  expect(binding.facts.operations.bootTargetHeadless).toMatchObject({ available: false });
  expect(binding.facts.operations.listApps).toEqual({ available: true });
  expect(binding.facts.operations.captureSnapshot).toEqual({ available: true });
  expect(binding.facts.operations.captureSnapshotWithCustomActions.available).toBe(
    runtimeDevice.platform === 'apple',
  );
  expect(binding.facts.operations.captureSnapshotWithoutActiveApp.available).toBe(
    runtimeDevice.platform === 'android',
  );
  expect(binding.facts.operations.setViewport).toMatchObject({ available: false });
  expect(binding.operations.setViewport).toBeUndefined();
  expect(binding.facts.operations.captureScreenshot).toEqual({ available: true });
  expect(binding.operations.captureScreenshot).toBeTypeOf('function');
  // R40/R41: interaction cells ride the same provider interactor the captures do.
  expect(binding.facts.operations.focusPoint).toEqual({ available: true });
  expect(binding.facts.operations.typeText).toEqual({ available: true });
  expect(binding.operations.focusPoint).toBeTypeOf('function');
  expect(binding.operations.typeText).toBeTypeOf('function');
  expect(binding.operations.captureSnapshot).toBeTypeOf('function');
  expect(binding.facts.operations.readTextAtPoint.available).toBe(true);
  expect(binding.operations.readTextAtPoint).toBeTypeOf('function');
  expectLimrunNavigationAndKeyboardFacts(binding, runtimeDevice);
  await expect(
    binding.operations.listApps?.({ device: runtimeDevice, filter: 'all' }),
  ).resolves.toEqual([]);
  await expect(binding.operations.ensureReady?.({})).resolves.toMatchObject({
    id: runtimeDevice.id,
    booted: true,
  });
  await expect(binding.operations.bootTarget?.({})).resolves.toMatchObject({
    id: runtimeDevice.id,
    booted: true,
  });
  if (runtimeDevice.platform === 'android') {
    await expect(binding.operations.appState?.()).resolves.toEqual({
      package: 'com.example.app',
      activity: '.MainActivity',
    });
  } else {
    await expect(binding.operations.appState?.()).resolves.toEqual({});
  }
});

test('fails closed for a stale Android identity before exposing facts or binding operations', async () => {
  const getAppState = vi.fn(async () => ({
    package: 'com.example.app',
    activity: '.MainActivity',
  }));
  const staleDevice: DeviceInfo = {
    platform: 'android',
    id: 'limrun:android:released-lease',
    name: 'Released Limrun Android',
    kind: 'emulator',
    target: 'mobile',
    booted: true,
  };
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      hasLiveSession: () => false,
      getAppState,
    }),
  );

  const facts = await owner.inspectFacts(staleDevice);
  expect(facts.operations.ensureReady).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(facts.operations.appState).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(facts.operations.captureSnapshot).toMatchObject({
    available: false,
    reason: 'owner-capability-missing',
  });
  expect(facts.operations.captureSnapshotWithCustomActions).toMatchObject({ available: false });
  expect(facts.operations.captureSnapshotWithoutActiveApp).toMatchObject({ available: false });
  expect(facts.operations.setViewport).toMatchObject({ available: false });
  expect(facts.operations.captureScreenshot).toMatchObject({ available: false });
  expect(facts.operations.focusPoint).toMatchObject({ available: false });
  expect(facts.operations.typeText).toMatchObject({ available: false });
  // Every keyboard operation shares the session gap, not a leaf's own refusal.
  for (const operation of ['keyboardStatus', 'keyboardDismiss', 'keyboardEnter'] as const) {
    expect(facts.operations[operation]).toMatchObject({
      available: false,
      reason: 'owner-capability-missing',
      hint: 'Limrun requires a matching live provider session for this device.',
    });
  }
  await expect(
    owner.bind({ device: staleDevice, intent: { kind: 'ordinary' }, scope }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'provider-session-unavailable' },
  });
  expect(getAppState).not.toHaveBeenCalled();
});

function expectLimrunNavigationAndKeyboardFacts(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  runtimeDevice: DeviceInfo,
): void {
  const isAndroid = runtimeDevice.platform === 'android';
  expect(binding.facts.operations.back).toEqual({ available: true });
  expect(binding.operations.back).toBeTypeOf('function');
  expect(binding.facts.operations.setOrientation).toEqual({ available: true });
  expect(binding.operations.setOrientation).toBeTypeOf('function');
  expect(binding.facts.operations.home).toEqual({ available: true });
  expect(binding.operations.home).toBeTypeOf('function');
  // tv-remote additionally requires a real TV target on the Android leg.
  expect(binding.facts.operations.tvRemote.available).toBe(false);
  expect(binding.operations.tvRemote).toBeUndefined();
  expect(binding.facts.operations.tvRemote).toMatchObject({
    hint: isAndroid
      ? 'tv-remote is supported only on Android TV targets.'
      : 'tv-remote is supported only on tvOS devices.',
  });
  // Limrun iOS rides the shared Apple runner facts, so all three keyboard legs answer there, as they
  // do on any other mobile Apple leaf.
  for (const operation of ['keyboardStatus', 'keyboardDismiss', 'keyboardEnter'] as const) {
    expect(binding.facts.operations[operation].available).toBe(true);
    expect(binding.operations[operation]).toBeTypeOf('function');
  }
}

const limrunAndroid = {
  platform: 'android' as const,
  id: 'limrun:android:lease-a',
  name: 'Limrun Android',
  kind: 'emulator' as const,
  target: 'mobile' as const,
  booted: true,
};

test('admits every gesture tier on a Limrun Android session', async () => {
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({ getInteractor: () => ({}) as never }),
  );
  const binding = await owner.bind({
    device: limrunAndroid,
    intent: { kind: 'ordinary' },
    scope,
  });
  for (const operation of [
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performMultiTouchGesturePlan',
    'performTargetAuthoredDrag',
    'gestureViewport',
    'scrollDirection',
  ] as const) {
    expect(binding.facts.operations[operation]).toEqual({ available: true });
    expect(binding.operations[operation]).toBeTypeOf('function');
  }
});

test('admits the shared Apple runner gestures on Limrun iOS', async () => {
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({ getInteractor: () => ({}) as never }),
  );
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
  for (const operation of [
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performMultiTouchGesturePlan',
    'performTargetAuthoredDrag',
    'gestureViewport',
  ] as const) {
    expect(binding.facts.operations[operation]).toEqual({ available: true });
    expect(binding.operations[operation]).toBeTypeOf('function');
  }
  expect(binding.facts.operations.scrollDirection).toEqual({ available: true });
  expect(binding.operations.scrollDirection).toBeTypeOf('function');
});

test('closes every Limrun gesture and scroll cell without a live session', async () => {
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({ getInteractor: () => ({}) as never, hasLiveSession: () => false }),
  );
  const facts = await owner.inspectFacts(limrunAndroid);
  for (const operation of [
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'performMultiTouchGesturePlan',
    'performTargetAuthoredDrag',
    'gestureViewport',
    'scrollDirection',
  ] as const) {
    expect(facts.operations[operation]).toMatchObject({
      available: false,
      reason: 'owner-capability-missing',
      hint: 'Limrun requires a matching live provider session for this device.',
    });
  }
});

test('an iOS limrun dump bounded to one entry reports unnamed traffic without its identities', async () => {
  // Five keep-alive requests CFNetwork logged no URL for, and no connection
  // line to resolve them against: many more unnamed tasks than maxEntries.
  const summaries = Array.from(
    { length: 5 },
    (_, index) =>
      `2026-09-09 18:22:28.167 Df app[1:2] [com.apple.CFNetwork:Summary] Task <2FAEF670>.<${index + 10}> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1}`,
  );
  const base = unusedHost();
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      host: {
        ...base,
        appLogs: {
          ...base.appLogs,
          readRecent: async () => ({
            path: '/sessions/session/app.log',
            exists: true,
            text: `${summaries.join('\n')}\n`,
            skippedLines: 0,
          }),
        },
      },
    }),
  );
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });

  const result = await binding.operations.networkDump?.({
    sessionId: 'session',
    lifetimeId: 'lifetime-1',
    maxEntries: 1,
    include: 'summary',
    maxPayloadChars: 2048,
    maxScanLines: 4000,
  });

  if (result?.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.unnamedRequests).toBe(5);
  expect(result.dump).not.toHaveProperty('unnamedRequestIds');
});

test.each([
  ['iOS simulator', device, 'ios', 'ios-simulator'],
  [
    'Android emulator',
    {
      platform: 'android' as const,
      id: 'limrun:android:lease-a',
      name: 'Limrun Android',
      kind: 'emulator' as const,
      target: 'mobile' as const,
      booted: true,
    },
    'android',
    'android',
  ],
] as const)(
  'persists the Limrun %s instance identity and backend when app logs start',
  async (_name, runtimeDevice, platform, backend) => {
    const dispose = vi.fn(async () => {});
    const reader = {
      platform,
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'attached' as const,
      readLogs: async () => '',
      [Symbol.asyncDispose]: dispose,
    };
    const base = unusedHost();
    const owner = createLimrunPlatformRuntimeOwner(
      limrunOwnerOptions({
        host: {
          ...base,
          outputs: {
            readTail: async () => '',
            openAppend: async () => ({
              write: async () => {},
              [Symbol.asyncDispose]: async () => {},
            }),
          },
          clock: {
            now: () => 100,
            sleep: async () => await new Promise<void>((resolve) => setTimeout(resolve, 0)),
          },
        },
        openCurrent: async () => reader,
      }),
    );
    const binding = await owner.bind({
      device: runtimeDevice,
      intent: { kind: 'ordinary' },
      scope,
    });

    await expect(binding.operations.appLogInspect?.()).resolves.toEqual({ backend });
    await expect(binding.operations.appLogDoctor?.({})).resolves.toMatchObject({
      backend,
      checks: { limrunSessionAvailable: true },
    });
    const started = await binding.operations.appLogStart?.({
      sessionId: 'session',
      lifetimeId: 'lifetime-1',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/session/app.log',
      fence: { token: 'fence', generation: 1 },
    });
    expect(started?.envelope.descriptor.body).toEqual({
      transport: 'limrun-log-poller',
      platform,
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'attached',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/session/app.log',
      lifetimeId: 'lifetime-1',
    });
    await expect(started?.pendingHandle.transfer().finish()).resolves.toMatchObject({
      status: 'completed',
      result: { backend },
    });
  },
);

test('refuses to start Limrun app logs without an active instance', async () => {
  const owner = createLimrunPlatformRuntimeOwner(limrunOwnerOptions());
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });

  await expect(binding.operations.appLogDoctor?.({})).resolves.toMatchObject({
    checks: { limrunSessionAvailable: false },
  });
  await expect(
    binding.operations.appLogStart?.({
      sessionId: 'session',
      lifetimeId: 'lifetime-1',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/session/app.log',
      fence: { token: 'fence', generation: 1 },
    }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: 'Limrun app logs require an active instance',
  });
});

test.each([device, limrunAndroid])(
  'pending release preserves runtime-hint support for $platform',
  async (runtimeDevice) => {
    const owner = createLimrunPlatformRuntimeOwner(
      limrunOwnerOptions({ hasLiveSession: () => false, hasPendingRelease: () => true }),
    );
    const binding = await owner.bind({
      device: runtimeDevice,
      intent: { kind: 'ordinary' },
      scope,
    });
    const available = runtimeDevice.platform === 'apple';
    expect((await owner.inspectFacts(runtimeDevice)).operations.clearRuntimeHints.available).toBe(
      available,
    );
    expect(binding.facts.operations.clearRuntimeHints.available).toBe(available);
    expect(binding.operations.clearRuntimeHints).toBeTypeOf(available ? 'function' : 'undefined');
    await binding[Symbol.asyncDispose]();
  },
);

test('network dump: a live capture with no requests yet says so and does not read the app log', async () => {
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({ liveNetworkCaptureEntries: () => [] }),
  );
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });

  expect(
    await binding.operations.networkDump?.({
      sessionId: 'session',
      lifetimeId: 'lifetime-1',
      maxEntries: 25,
      include: 'headers',
      maxPayloadChars: 2048,
      maxScanLines: 4000,
    }),
  ).toEqual({
    source: 'provider',
    backend: 'limrun-tunnel',
    entries: [],
    notes: ['No requests have passed through the Limrun network capture yet.'],
  });
});

test.each([
  ['a live capture serves its tunnel requests', [harEntry(1)], 'provider'],
  ['no live capture reads the session app log', undefined, 'app-log'],
] as const)('network dump: %s', async (_name, captured, source) => {
  const liveNetworkCaptureEntries = vi.fn(() => captured);
  const owner = createLimrunPlatformRuntimeOwner(limrunOwnerOptions({ liveNetworkCaptureEntries }));
  const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });

  const result = await binding.operations.networkDump?.({
    sessionId: 'session',
    lifetimeId: 'lifetime-1',
    maxEntries: 25,
    include: 'headers',
    maxPayloadChars: 2048,
    maxScanLines: 4000,
  });

  expect(liveNetworkCaptureEntries).toHaveBeenCalledWith(device);
  expect(result?.source).toBe(source);
  if (result?.source === 'provider') {
    expect(result.entries).toEqual([
      expect.objectContaining({
        url: 'https://api.example.test/items/1?REDACTED',
        requestHeaders: expect.objectContaining({ Authorization: '[REDACTED]' }),
      }),
    ]);
  }
});
