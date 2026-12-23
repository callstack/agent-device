import {
  createTestDeviceInventoryGateways,
  createTestDeviceInventoryGatewaysFromProvider,
} from '@agent-device/device-selection/inventory-gateways-fixtures';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import {
  createDurableResourceEnvelope,
  createScreenRecordingLiveHandle,
} from '@agent-device/capture-kit';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { deviceIdentity } from '@agent-device/kernel/device';
import { test, expect, vi, beforeEach } from 'vitest';
import { legacyDispatchCapture } from '../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import fs from 'node:fs';
import path from 'node:path';
import { forwardingCreateCommandSurface as testCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';

vi.mock('@agent-device/platform-apple/runner/operations', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/runner/operations')>();
  return { ...actual, stopIosRunnerSession: vi.fn(async () => {}) };
});

vi.mock('../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));

import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
  systemRuntimeSpies,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import {
  snapshotRuntimeOperationFacts,
  type SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import { unavailableBinding } from '../../__tests__/support/unavailable-device-runtime-gateway.ts';
import { snapshotRuntimeFixture } from '../../__tests__/support/snapshot-runtime-fixture.ts';
import type { SessionState } from '../../core/session-state.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import type { DeviceRuntimeGateway } from '@agent-device/contracts/platform-runtime';
import {
  type PlatformRuntimeOperations,
  snapshotRuntimePlanUses,
} from '@agent-device/contracts/platform-runtime-operations';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';

function snapshotDeviceRuntimeGateway(): DeviceRuntimeGateway<PlatformRuntimeOperations> {
  const runtime = snapshotRuntimeFixture();
  return {
    inspectFacts: runtime.inspectFacts,
    bind: async ({ device }) => {
      const [facts, binding] = await Promise.all([
        runtime.inspectFacts(device),
        runtime.bindDevice(device, snapshotRuntimePlanUses[2]),
      ]);
      return {
        ...binding,
        facts,
        [Symbol.asyncDispose]: async () => {},
      };
    },
    shutdown: async () => {},
  };
}

function activeAppSnapshotGateway(
  allowWithoutActiveApp = false,
): DeviceRuntimeGateway<PlatformRuntimeOperations> {
  const available = { available: true } as const;
  const unsupported = { available: false, reason: 'unsupported-platform-leaf' as const } as const;
  const withoutActiveApp = allowWithoutActiveApp ? available : unsupported;
  return {
    inspectFacts: async (device) => {
      const base = await unavailableBinding(device);
      return {
        ...base.facts,
        operations: {
          ...base.facts.operations,
          ...snapshotRuntimeOperationFacts({
            capture: available,
            customActions: unsupported,
            withoutActiveApp,
          }),
        },
      };
    },
    bind: async ({ device }) => {
      const base = await unavailableBinding(device);
      return {
        ...base,
        facts: {
          ...base.facts,
          operations: {
            ...base.facts.operations,
            ...snapshotRuntimeOperationFacts({
              capture: available,
              customActions: unsupported,
              withoutActiveApp,
            }),
          },
        },
        operations: {
          ...base.operations,
          captureSnapshot: async (input) =>
            (await legacyDispatchCapture(
              device,
              'snapshot',
              [],
              undefined,
              input.execution,
            )) as SnapshotResult,
        },
        [Symbol.asyncDispose]: async () => {},
      };
    },
    shutdown: async () => {},
  };
}

function makeIosSession(name: string): SessionState {
  return {
    name,
    createdAt: Date.now(),
    actions: [],
    device: {
      platform: 'apple',
      target: 'mobile',
      id: 'SIM-001',
      name: 'iPhone 16',
      kind: 'simulator',
      booted: true,
      simulatorSetPath: '/tmp/tenant-a/set',
    },
  };
}

function makeAndroidSession(name: string, id = 'emulator-5554'): SessionState {
  return {
    name,
    createdAt: Date.now(),
    actions: [],
    device: {
      platform: 'android',
      target: 'mobile',
      id,
      name: id === 'emulator-5554' ? 'Pixel 9 Pro XL' : 'Pixel 8',
      kind: 'emulator',
      booted: true,
    },
  };
}

beforeEach(() => {
  legacyDispatchCapture.mockReset();
  legacyDispatchCapture.mockResolvedValue({ nodes: [] });
});

function installGatedDispatch(): {
  order: string[];
  getMaxActive: () => number;
  releaseNext: () => void;
} {
  const order: string[] = [];
  const gates: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;

  legacyDispatchCapture.mockImplementation(async (device, command) => {
    order.push(`start-${command}-${device.id}`);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((resolve) => {
      gates.push(() => {
        active -= 1;
        order.push(`end-${command}-${device.id}`);
        resolve();
      });
    });
    return { nodes: [] };
  });

  return {
    order,
    getMaxActive: () => maxActive,
    releaseNext: () => {
      gates.shift()?.();
    },
  };
}

test('direct daemon requests cannot bypass reject lock policy for existing sessions', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  sessionStore.publish('qa-ios', makeIosSession('qa-ios'));

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'home',
    positionals: [],
    flags: {
      udid: 'SIM-999',
    },
    meta: {
      lockPolicy: 'reject',
    },
  });

  expect(legacyDispatchCapture).not.toHaveBeenCalled();
  expect(response.ok).toBe(false);
  if (!response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/--udid=SIM-999/i);
    expect(response.error.hint).toMatch(/open it with a different --session name/i);
    expect(response.error.hint).toMatch(/agent-device close --session qa-ios/i);
  }
});

test('a fresh named session with a matching explicit serial waits for the holder, then is refused', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  const dispatchGate = installGatedDispatch();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
      makeAndroidSession('inventory').device,
    ]),
    deviceRuntimeGateway: snapshotDeviceRuntimeGateway(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const first = handler({
    token: 'test-token',
    session: 'qa-android-a',
    command: 'snapshot',
    positionals: [],
    flags: {
      serial: 'emulator-5554',
    },
    meta: {
      requestId: 'req-fresh-lock-a',
      lockPolicy: 'reject',
      lockPlatform: 'android',
    },
  });

  await vi.waitFor(() => {
    expect(dispatchGate.order).toEqual(['start-snapshot-emulator-5554']);
  });

  const second = handler({
    token: 'test-token',
    session: 'qa-android-b',
    command: 'snapshot',
    positionals: [],
    flags: {
      serial: 'emulator-5554',
    },
    meta: {
      requestId: 'req-fresh-lock-b',
      lockPolicy: 'reject',
      lockPlatform: 'android',
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(dispatchGate.order).toEqual(['start-snapshot-emulator-5554']);

  dispatchGate.releaseNext();

  const [firstResponse, secondResponse] = await Promise.all([first, second]);

  expect(firstResponse.ok).toBe(true);
  expect(secondResponse).toMatchObject({
    ok: false,
    error: {
      code: 'DEVICE_IN_USE',
      details: { session: 'qa-android-a', deviceId: 'emulator-5554' },
    },
  });
  expect(dispatchGate.order).toEqual([
    'start-snapshot-emulator-5554',
    'end-snapshot-emulator-5554',
  ]);
  expect(sessionStore.get('qa-android-a')?.device.id).toBe('emulator-5554');
  expect(sessionStore.get('qa-android-b')).toBeUndefined();
});

test('fresh named sessions with the same name serialize first binding before rejecting another device', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  const firstDevice = makeAndroidSession('inventory').device;
  const secondDevice: SessionState['device'] = {
    ...makeAndroidSession('inventory-2', 'emulator-5556').device,
  };
  const dispatchGate = installGatedDispatch();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
      firstDevice,
      secondDevice,
    ]),
    deviceRuntimeGateway: snapshotDeviceRuntimeGateway(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const first = handler({
    token: 'test-token',
    session: 'qa-android',
    command: 'snapshot',
    positionals: [],
    flags: {
      serial: 'emulator-5554',
    },
    meta: {
      requestId: 'req-fresh-same-session-a',
      lockPolicy: 'reject',
      lockPlatform: 'android',
    },
  });

  await vi.waitFor(() => {
    expect(dispatchGate.order).toEqual(['start-snapshot-emulator-5554']);
  });

  const second = handler({
    token: 'test-token',
    session: 'qa-android',
    command: 'snapshot',
    positionals: [],
    flags: {
      serial: 'emulator-5556',
    },
    meta: {
      requestId: 'req-fresh-same-session-b',
      lockPolicy: 'reject',
      lockPlatform: 'android',
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(dispatchGate.order).toEqual(['start-snapshot-emulator-5554']);

  dispatchGate.releaseNext();

  const [firstResponse, secondResponse] = await Promise.all([first, second]);

  expect(firstResponse.ok).toBe(true);
  expect(secondResponse.ok).toBe(false);
  if (!secondResponse.ok) {
    expect(secondResponse.error.code).toBe('INVALID_ARGS');
    expect(secondResponse.error.message).toMatch(/--serial=emulator-5556/i);
  }
  expect(dispatchGate.order).toEqual([
    'start-snapshot-emulator-5554',
    'end-snapshot-emulator-5554',
  ]);
  expect(dispatchGate.getMaxActive()).toBe(1);
  expect(legacyDispatchCapture).toHaveBeenCalledTimes(1);
  expect(sessionStore.get('qa-android')?.device.id).toBe('emulator-5554');
});

test('a fresh named session with only a lock platform default waits for the holder, then is refused', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  const dispatchGate = installGatedDispatch();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
      makeAndroidSession('inventory').device,
    ]),
    deviceRuntimeGateway: snapshotDeviceRuntimeGateway(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const first = handler({
    token: 'test-token',
    session: 'qa-default-a',
    command: 'snapshot',
    positionals: [],
    flags: {},
    meta: {
      requestId: 'req-fresh-default-lock-a',
      lockPolicy: 'reject',
      lockPlatform: 'android',
    },
  });

  await vi.waitFor(() => {
    expect(dispatchGate.order).toEqual(['start-snapshot-emulator-5554']);
  });

  const second = handler({
    token: 'test-token',
    session: 'qa-default-b',
    command: 'snapshot',
    positionals: [],
    flags: {},
    meta: {
      requestId: 'req-fresh-default-lock-b',
      lockPolicy: 'reject',
      lockPlatform: 'android',
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(dispatchGate.order).toEqual(['start-snapshot-emulator-5554']);

  dispatchGate.releaseNext();

  const [firstResponse, secondResponse] = await Promise.all([first, second]);

  expect(firstResponse.ok).toBe(true);
  expect(secondResponse).toMatchObject({
    ok: false,
    error: {
      code: 'DEVICE_IN_USE',
      details: { session: 'qa-default-a', deviceId: 'emulator-5554' },
    },
  });
  expect(dispatchGate.order).toEqual([
    'start-snapshot-emulator-5554',
    'end-snapshot-emulator-5554',
  ]);
  expect(sessionStore.get('qa-default-a')?.device.id).toBe('emulator-5554');
  expect(sessionStore.get('qa-default-b')).toBeUndefined();
});

test('fresh named sessions reject incompatible selector combinations before binding', async () => {
  const cases = [
    {
      name: 'ios-serial',
      flags: { serial: 'emulator-5554' },
      meta: { lockPolicy: 'reject', lockPlatform: 'ios' },
      conflict: /--serial=emulator-5554/i,
    },
    {
      name: 'ios-android-platform',
      flags: { platform: 'android', udid: 'SIM-001' },
      meta: { lockPolicy: 'reject', lockPlatform: 'ios' },
      conflict: /--platform=android/i,
    },
    {
      name: 'ios-desktop-target',
      flags: { target: 'desktop' },
      meta: { lockPolicy: 'reject', lockPlatform: 'ios' },
      conflict: /--target=desktop/i,
    },
    {
      name: 'macos-udid',
      flags: { udid: 'SIM-001', iosSimulatorDeviceSet: '/tmp/tenant-a/set' },
      meta: { lockPolicy: 'reject', lockPlatform: 'macos' },
      conflict: /--udid=SIM-001/i,
    },
    {
      name: 'apple-macos-udid',
      flags: { platform: 'macos', udid: 'SIM-001' },
      meta: { lockPolicy: 'reject', lockPlatform: 'apple' },
      conflict: /--udid=SIM-001/i,
    },
    {
      name: 'apple-macos-simulator-set',
      flags: { platform: 'macos', iosSimulatorDeviceSet: '/tmp/tenant-a/set' },
      meta: { lockPolicy: 'reject', lockPlatform: 'apple' },
      conflict: /--ios-simulator-device-set=\/tmp\/tenant-a\/set/i,
    },
  ] as const;

  for (const testCase of cases) {
    const sessionStore = makeSessionStore('agent-device-router-lock-');
    const handler = createRequestHandler({
      host: createTestHostEnvironment(),
      createCommandSurface: testCreateCommandSurface,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      token: 'test-token',
      sessionStore,
      leaseRegistry: new LeaseRegistry(),
      deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
        makeIosSession('inventory').device,
      ]),
      trackDownloadableArtifact: () => 'artifact-id',
    });

    const response = await handler({
      token: 'test-token',
      session: testCase.name,
      command: 'snapshot',
      positionals: [],
      flags: testCase.flags,
      meta: {
        requestId: `req-${testCase.name}`,
        ...testCase.meta,
      },
    });

    expect(response.ok).toBe(false);
    if (!response.ok) {
      expect(response.error.code).toBe('INVALID_ARGS');
      expect(response.error.message).toMatch(testCase.conflict);
    }
    expect(legacyDispatchCapture).not.toHaveBeenCalled();
    expect(sessionStore.get(testCase.name)).toBeUndefined();
    legacyDispatchCapture.mockClear();
  }
});

test('batch steps cannot bypass reject lock policy on nested direct requests', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  sessionStore.publish('qa-ios', makeIosSession('qa-ios'));

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'batch',
    positionals: [],
    flags: {
      batchSteps: [
        {
          command: 'home',
          flags: {
            serial: 'emulator-5554',
          },
        },
      ],
    },
    meta: {
      lockPolicy: 'reject',
    },
  });

  expect(legacyDispatchCapture).not.toHaveBeenCalled();
  expect(response.ok).toBe(false);
  if (!response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/Batch failed at step 1/i);
    expect(response.error.message).toMatch(/--serial=emulator-5554/i);
    expect(response.error.hint).toMatch(/open it with a different --session name/i);
    expect(response.error.hint).toMatch(/agent-device close --session qa-ios/i);
  }
});

test('direct daemon requests apply strip lock policy for existing sessions before dispatch', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  sessionStore.publish('qa-ios', makeIosSession('qa-ios'));
  systemRuntimeSpies.appSwitcher.mockClear();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'app-switcher',
    positionals: [],
    flags: {
      target: 'tv',
      device: 'iPhone 16',
    },
    meta: {
      lockPolicy: 'strip',
    },
  });

  expect(systemRuntimeSpies.appSwitcher).toHaveBeenCalledTimes(1);
  expect(response.ok).toBe(true);
  const action = sessionStore.get('qa-ios')?.actions.at(-1);
  expect(action?.flags.platform).toBe('ios');
  expect(action?.flags.target).toBe(undefined);
  expect(action?.flags.device).toBe('iPhone 16');
});

test('strip lock policy still refuses a request naming a different device, before dispatch', async () => {
  // The wrong-device footgun: `strip` used to delete --udid and run the command against the bound
  // session's device instead. A request that names another device must fail, not silently retarget.
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  sessionStore.publish('qa-ios', makeIosSession('qa-ios'));
  let dispatchCalls = 0;
  legacyDispatchCapture.mockImplementation(async () => {
    dispatchCalls += 1;
    return {};
  });

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'home',
    positionals: [],
    flags: {
      udid: 'SIM-999',
    },
    meta: {
      lockPolicy: 'strip',
    },
  });

  expect(dispatchCalls).toBe(0);
  expect(response.ok).toBe(false);
  expect(response.ok === false && response.error.code).toBe('INVALID_ARGS');
  expect(response.ok === false && response.error.hint).not.toContain('--session-lock');
});

test('batch preserves tenant-scoped session names across nested requests', async () => {
  const sessionStore = makeSessionStore('agent-device-router-lock-');
  sessionStore.publish('tenant-a:default', makeIosSession('tenant-a:default'));
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
  });
  systemRuntimeSpies.appSwitcher.mockClear();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry,
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'default',
    command: 'batch',
    positionals: [],
    flags: {
      batchSteps: [{ command: 'app-switcher' }],
    },
    meta: {
      tenantId: 'tenant-a',
      runId: 'run-1',
      leaseId: lease.leaseId,
      sessionIsolation: 'tenant',
    },
  });

  expect(response.ok).toBe(true);
  expect(systemRuntimeSpies.appSwitcher).toHaveBeenCalledTimes(1);
  expect(sessionStore.get('tenant-a:default')?.actions.at(-1)?.command).toBe('app-switcher');
});

function makeIosAppSession(name: string, physical = false): SessionState {
  const base = makeIosSession(name);
  return {
    ...base,
    appBundleId: 'com.example.app',
    device: physical
      ? {
          platform: 'apple',
          appleOs: 'ios',
          target: 'mobile',
          id: 'IOS-PHYSICAL-1',
          name: 'iPhone Physical',
          kind: 'device',
        }
      : { ...base.device, appleOs: 'ios' },
  };
}

function makeTestRecordingHandle(outPath: string, onFinish?: () => Promise<void>) {
  return createScreenRecordingLiveHandle(
    {
      backend: 'iOS USB screen capture',
      outPath,
      startedAt: 1_000,
      scope: 'app',
      showTouches: true,
      recordOnlySession: false,
      gestureEvents: [],
    },
    {
      finish: async (snapshot) => {
        await onFinish?.();
        return {
          status: 'completed',
          result: {
            backend: snapshot.backend,
            outPath: snapshot.outPath,
            startedAt: snapshot.startedAt,
            completedAt: snapshot.startedAt + 10,
            scope: snapshot.scope,
            showTouches: snapshot.showTouches,
            recordOnlySession: snapshot.recordOnlySession,
          },
        };
      },
      forceCleanup: async () => ({ status: 'cleaned' }),
    },
  );
}

function makeRecordingTestHandler(
  sessionStore: ReturnType<typeof makeSessionStore>,
  session: SessionState,
  deviceRuntimeGateway: DeviceRuntimeGateway<PlatformRuntimeOperations>,
) {
  return createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
      session.device,
    ]),
    deviceRuntimeGateway,
    trackDownloadableArtifact: () => 'artifact-id',
  });
}

function attachActiveTestRecording(
  sessionStore: ReturnType<typeof makeSessionStore>,
  sessionName: string,
  outPath: string,
  onFinish?: () => Promise<void>,
) {
  const ref = sessionStore.lookup(sessionName)!;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'mp4');
  const envelope = createDurableResourceEnvelope({
    resourceKind: 'screen-recording',
    sessionId: sessionName,
    device: deviceIdentity(ref.session.device),
    owner: localRuntimeOwner(ref.session.device.platform),
    fence: { token: 'test-screen-recording', generation: 1 },
    lifecycle: 'open',
    descriptor: { version: 1, body: { backend: 'usb-capture', outputPath: outPath } },
    metadata: { phase: 'active' },
  });
  screenRecordingResourceStore.write(
    screenRecordingResourceStore.resolvePath(sessionStore.resolveSessionDir(sessionName)),
    envelope,
  );
  sessionStore.update(ref, {
    screenRecording: { handle: makeTestRecordingHandle(outPath, onFinish), envelope },
  });
}

test('record stop completes out-of-band while an in-flight snapshot on the same session is wedged', async () => {
  const sessionStore = makeSessionStore('agent-device-router-record-stop-oob-');
  const outPath = path.join(mkdtempForTestSync('record-stop-oob-out-'), 'capture.mp4');
  const session = makeIosAppSession('qa-ios', true);
  sessionStore.publish('qa-ios', session);
  attachActiveTestRecording(sessionStore, 'qa-ios', outPath);
  const dispatchGate = installGatedDispatch();
  const handler = makeRecordingTestHandler(sessionStore, session, activeAppSnapshotGateway());

  const snapshotPromise = handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'snapshot',
    positionals: [],
  });
  await vi.waitFor(() => expect(dispatchGate.order).toEqual(['start-snapshot-IOS-PHYSICAL-1']), {
    timeout: 5_000,
  });

  let stopSettled = false;
  const stopPromise = handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'record',
    positionals: ['stop'],
  }).then((res) => {
    stopSettled = true;
    return res;
  });

  // Must resolve promptly before the wedged snapshot unblocks or hits its timeout.
  await vi.waitFor(() => expect(stopSettled).toBe(true), { timeout: 250 });
  expect(await stopPromise).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  // Phase 2 waits for the snapshot's session lock so concurrent session writes are never lost.
  expect(sessionStore.get('qa-ios')?.screenRecording).toBeDefined();

  dispatchGate.releaseNext();
  expect((await snapshotPromise).ok).toBe(true);
  await vi.waitFor(() => expect(sessionStore.get('qa-ios')?.screenRecording).toBeUndefined(), {
    timeout: 2_000,
  });
});

test('two-phase record stop preserves record-only session when open holds session lock', async () => {
  const sessionStore = makeSessionStore('agent-device-router-record-only-open-');
  const outPath = path.join(mkdtempForTestSync('record-only-open-out-'), 'capture.mp4');
  const session: SessionState = {
    ...makeIosAppSession('qa-ios', true),
    recordOnlySession: true,
    appBundleId: undefined,
  };
  sessionStore.publish('qa-ios', session);
  attachActiveTestRecording(sessionStore, 'qa-ios', outPath);
  const leaseRegistry = new LeaseRegistry();
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry,
    deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
      session.device,
    ]),
    deviceRuntimeGateway: activeAppSnapshotGateway(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const { getLeaseRegistryExecutionLocks } = await import('../request-execution-scope.ts');
  const { withRequestExecutionLockKeys } = await import('../request-execution-locks.ts');

  // Hold the session lock like an in-flight `open` attaching an app on the record-only session.
  let releaseOpen: (() => void) | undefined;
  let openEntered = false;
  const openPromise = withRequestExecutionLockKeys(
    getLeaseRegistryExecutionLocks(leaseRegistry),
    ['session:qa-ios'],
    async () => {
      openEntered = true;
      await new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      const ref = sessionStore.lookup('qa-ios')!;
      sessionStore.update(ref, { appBundleId: 'com.example.app' });
    },
  );
  await vi.waitFor(() => expect(openEntered).toBe(true));

  const stopRes = await handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'record',
    positionals: ['stop'],
  });
  expect(stopRes).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  // Session must still exist while the concurrent command holds the session lock.
  expect(sessionStore.get('qa-ios')).toBeDefined();

  releaseOpen?.();
  await openPromise;

  await vi.waitFor(() => expect(sessionStore.get('qa-ios')?.screenRecording).toBeUndefined(), {
    timeout: 2_000,
  });
  expect(sessionStore.get('qa-ios')?.appBundleId).toBe('com.example.app');
});

test('two-phase record stop pinned to recording A never clears replacement recording B', async () => {
  const sessionStore = makeSessionStore('agent-device-router-record-stop-pinned-');
  const outPathA = path.join(mkdtempForTestSync('record-stop-pinned-a-'), 'a.mp4');
  const outPathB = path.join(mkdtempForTestSync('record-stop-pinned-b-'), 'b.mp4');
  const session = makeIosAppSession('qa-ios', true);
  sessionStore.publish('qa-ios', session);
  let releaseStopA: (() => void) | undefined;
  let stopAEntered = false;
  attachActiveTestRecording(sessionStore, 'qa-ios', outPathA, async () => {
    stopAEntered = true;
    await new Promise<void>((resolve) => {
      releaseStopA = resolve;
    });
  });
  const handler = makeRecordingTestHandler(sessionStore, session, lifecycleDeviceRuntimeGateway);

  const stopAPromise = handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'record',
    positionals: ['stop'],
  });
  await vi.waitFor(() => expect(stopAEntered).toBe(true));

  // Replace the session lifetime and attach recording B while A is still exporting.
  const oldRef = sessionStore.lookup('qa-ios')!;
  sessionStore.retire(oldRef);
  sessionStore.publish('qa-ios', makeIosAppSession('qa-ios', true));
  attachActiveTestRecording(sessionStore, 'qa-ios', outPathB);
  const replacementB = sessionStore.get('qa-ios')?.screenRecording;
  expect(replacementB).toBeDefined();

  releaseStopA?.();
  const stopARes = await stopAPromise;
  expect(stopARes).toMatchObject({ ok: true, data: { recording: 'stopped', outPath: outPathA } });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(sessionStore.get('qa-ios')?.screenRecording).toBe(replacementB);
});

test('record stop waits for an in-flight close and replays completed export after close retires the session', async () => {
  const sessionStore = makeSessionStore('agent-device-router-close-then-stop-');
  const outPath = path.join(mkdtempForTestSync('close-then-stop-out-'), 'capture.mp4');
  const session = makeIosAppSession('qa-ios');
  sessionStore.publish('qa-ios', session);
  let releaseCloseFinish: (() => void) | undefined;
  let closeFinishEntered = false;
  attachActiveTestRecording(sessionStore, 'qa-ios', outPath, async () => {
    closeFinishEntered = true;
    await new Promise<void>((resolve) => {
      releaseCloseFinish = resolve;
    });
  });
  const handler = makeRecordingTestHandler(sessionStore, session, lifecycleDeviceRuntimeGateway);

  const closePromise = handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'close',
    positionals: [],
  });
  await vi.waitFor(() => expect(closeFinishEntered).toBe(true));

  let stopSettled = false;
  const stopPromise = handler({
    token: 'test-token',
    session: 'qa-ios',
    command: 'record',
    positionals: ['stop'],
  }).then((res) => {
    stopSettled = true;
    return res;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(stopSettled).toBe(false);

  releaseCloseFinish?.();
  const [closeRes, stopRes] = await Promise.all([closePromise, stopPromise]);
  expect(closeRes.ok).toBe(true);
  expect(stopRes).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
});
