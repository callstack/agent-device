import {
  createTestDeviceInventoryGateways,
  createTestDeviceInventoryGatewaysFromProvider,
} from '@agent-device/device-selection/inventory-gateways-fixtures';
import { test, expect, vi, beforeEach } from 'vitest';
import { legacyDispatchCapture } from '../../__tests__/support/legacy-snapshot-capture-fixture.ts';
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
      name: 'macos-simulator-set',
      flags: { iosSimulatorDeviceSet: '/tmp/tenant-a/set' },
      meta: { lockPolicy: 'reject', lockPlatform: 'macos' },
      conflict: /--ios-simulator-device-set=\/tmp\/tenant-a\/set/i,
    },
    {
      name: 'macos-other-udid',
      flags: { udid: 'SIM-001' },
      meta: { lockPolicy: 'reject', lockPlatform: 'macos' },
      code: 'DEVICE_NOT_FOUND',
      conflict: /No Apple device with UDID SIM-001/,
    },
    {
      name: 'apple-macos-other-udid',
      flags: { platform: 'macos', udid: 'SIM-001' },
      meta: { lockPolicy: 'reject', lockPlatform: 'apple' },
      code: 'DEVICE_NOT_FOUND',
      conflict: /No Apple device with UDID SIM-001/,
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
      expect(response.error.code).toBe('code' in testCase ? testCase.code : 'INVALID_ARGS');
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
