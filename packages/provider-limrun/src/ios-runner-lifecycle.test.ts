import { expect, test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { createLimrunRuntime } from './runtime.ts';
import type { LimrunRuntimeDependencies } from './runtime-dependencies.ts';
import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import { testIosRunner } from './ios-runner.fixtures.ts';
import { unusedLimrunRuntimeHost, limrunRuntimeScope } from './runtime.fixtures.ts';
import { closeApplicationRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import { narrowDeviceBinding } from '@agent-device/contracts/platform-runtime';

const clients = vi.hoisted(() => ({
  keepAlive: vi.fn(),
  disconnect: vi.fn(),
  deleteInstance: vi.fn(async () => {}),
}));
vi.mock('@limrun/api', () => ({
  default: class {
    iosInstances = {
      create: async () => ({
        metadata: { id: 'ios_test' },
        status: { apiUrl: 'https://sim.example/api', token: 'instance-token' },
      }),
      delete: clients.deleteInstance,
    };
  },
}));
vi.mock('@limrun/api/ios-client', () => ({
  createInstanceClient: async () => ({
    deviceInfo: { model: 'iPhone', osVersion: '27.2.1' },
    disconnect: clients.disconnect,
    getConnectionState: () => 'connected',
    keepAlive: clients.keepAlive,
  }),
}));

for (const attached of [false, true]) {
  test(`releases an ${attached ? 'attached' : 'owned'} simulator lease when runner creation fails`, async () => {
    clients.disconnect.mockClear();
    clients.deleteInstance.mockClear();
    const runtime = createLimrunRuntime(
      {
        apiKey: 'api-key',
        ...(attached
          ? { instances: { ios: { apiUrl: 'https://sim.example/api', token: 'instance-token' } } }
          : {}),
      },
      {
        clientVersion: 'test',
        android: {},
        host: {},
        ios: {
          createRunner: async () => {
            throw new Error('runner unavailable');
          },
        },
      } as unknown as LimrunRuntimeDependencies,
    );
    const lease: DeviceLease = {
      leaseId: 'lease-ios',
      tenantId: 'test',
      runId: 'run',
      backend: 'ios-instance',
      leaseProvider: 'limrun',
      createdAt: 1,
      heartbeatAt: 1,
      expiresAt: 60001,
    };
    try {
      await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toThrow('runner unavailable');
      expect(clients.disconnect).toHaveBeenCalledTimes(1);
      expect(clients.deleteInstance).toHaveBeenCalledTimes(attached ? 0 : 1);
    } finally {
      await runtime.shutdown();
    }
  });
}

test('the first lease beat after attach keeps an iOS instance active without idle keep-alive', async () => {
  const runtime = createLimrunRuntime(
    { instances: { ios: { apiUrl: 'https://sim.example/api', token: 'instance-token' } } },
    stubLimrunRuntimeDependencies(),
  );
  const lease: DeviceLease = {
    leaseId: 'lease-ios-beat',
    tenantId: 'test',
    runId: 'run',
    backend: 'ios-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60001,
  };
  try {
    await runtime.leaseLifecycle.allocate!(lease);
    await runtime.leaseLifecycle.heartbeat!(lease);
    expect(clients.keepAlive).toHaveBeenCalledOnce();
    clients.keepAlive.mockImplementationOnce(() => {
      throw new Error('socket closing');
    });
    await expect(runtime.leaseLifecycle.heartbeat!(lease)).resolves.toBeUndefined();
  } finally {
    await runtime.shutdown();
  }
});

test('a Limrun iPhone carries the reported OS version through to runner admission', async () => {
  const runtime = createLimrunRuntime({ apiKey: 'api-key' }, stubLimrunRuntimeDependencies());
  const lease: DeviceLease = {
    leaseId: 'lease-ios-version',
    tenantId: 'test',
    runId: 'run',
    backend: 'ios-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60001,
  };
  try {
    await runtime.leaseLifecycle.allocate!(lease);
    const devices = await runtime.deviceInventoryProvider({
      leaseProvider: 'limrun',
      leaseId: lease.leaseId,
    });
    expect(devices?.[0]?.osVersion).toBe('27.2.1');
  } finally {
    await runtime.shutdown();
  }
});

for (const attached of [false, true]) {
  test(`one teardown stops the ${attached ? 'attached' : 'owned'} simulator runner before disconnect`, async () => {
    clients.disconnect.mockClear();
    clients.deleteInstance.mockClear();
    const dependencies = stubLimrunRuntimeDependencies();
    let reportStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });
    let reportStopped!: () => void;
    const stopped = new Promise<void>((resolve) => {
      reportStopped = resolve;
    });
    const dispose = vi.fn(async () => {
      reportStarted();
      await stopped;
    });
    const runtime = createLimrunRuntime(
      {
        apiKey: 'api-key',
        ...(attached
          ? { instances: { ios: { apiUrl: 'https://sim.example/api', token: 'instance-token' } } }
          : {}),
      },
      {
        ...dependencies,
        ios: { ...dependencies.ios, createRunner: async () => ({ ...testIosRunner, dispose }) },
      },
    );
    const lease: DeviceLease = {
      leaseId: 'lease-ios-dispose',
      tenantId: 'test',
      runId: 'run',
      backend: 'ios-instance',
      leaseProvider: 'limrun',
      createdAt: 1,
      heartbeatAt: 1,
      expiresAt: 60001,
    };
    try {
      await runtime.leaseLifecycle.allocate!(lease);
      const release = runtime.leaseLifecycle.release!(lease);
      const shutdown = runtime.shutdown();
      await started;
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(clients.disconnect).not.toHaveBeenCalled();
      expect(clients.deleteInstance).toHaveBeenCalledTimes(attached ? 0 : 1);
      reportStopped();
      await Promise.all([release, shutdown]);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(clients.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      reportStopped();
      await runtime.shutdown();
    }
  });
}

test('a failed instance delete keeps only cleanup operations available until shutdown retries', async () => {
  clients.disconnect.mockClear();
  clients.deleteInstance.mockClear();
  clients.deleteInstance.mockRejectedValueOnce(new Error('Delete refused'));
  const registration = createLimrunRuntime({ apiKey: 'api-key' }, stubLimrunRuntimeDependencies(), {
    includePlatformModule: true,
  });
  const lease: DeviceLease = {
    leaseId: 'lease-retry',
    tenantId: 'test',
    runId: 'run',
    backend: 'ios-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60001,
  };
  const inventoryRequest = { leaseProvider: 'limrun', leaseId: lease.leaseId };
  try {
    await registration.runtime.leaseLifecycle.allocate!(lease);
    const [device] = (await registration.runtime.deviceInventoryProvider(inventoryRequest))!;
    const owner = await registration.platformModule.loadRuntime(unusedLimrunRuntimeHost());
    const bind = () =>
      owner.bind({ device: device!, intent: { kind: 'ordinary' }, scope: limrunRuntimeScope });
    const releaseLease = async (leaseId: string) => {
      expect(leaseId).toBe(lease.leaseId);
      const outcome = await registration.runtime.leaseLifecycle.release!(lease);
      if (outcome?.release === 'unknown') throw outcome.error;
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    };
    await expect((await bind()).operations.shutdownTarget!({ releaseLease })).rejects.toMatchObject(
      {
        details: { reason: 'limrun_instance_delete_unconfirmed' },
      },
    );
    expect(registration.runtime.getInteractor(device!)).toBeUndefined();
    expect(await registration.runtime.deviceInventoryProvider(inventoryRequest)).toEqual([device]);
    const retry = await bind();
    expect(retry.facts.operations.openApplication.available).toBe(false);
    expect(retry.facts.operations.bootTarget.available).toBe(false);
    expect(retry.facts.operations.shutdownTarget.available).toBe(true);
    expect(retry.operations.openApplication).toBeUndefined();
    await expect(
      retry.operations.closeApplication!({
        positionals: ['com.example.app'],
        surface: 'app',
        execution: {},
      }),
    ).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND' });
    const close = narrowDeviceBinding(retry, closeApplicationRuntimeUse);
    await close.operations.finalizeApplicationClose({
      surface: 'app',
      retainRunner: false,
      stateDir: '/tmp',
      shutdownTarget: true,
    });
    await expect(close.operations.shutdownTarget!({ releaseLease })).resolves.toMatchObject({
      success: true,
    });
    expect(clients.deleteInstance).toHaveBeenCalledTimes(2);
    expect(clients.disconnect).toHaveBeenCalledOnce();
    expect(await registration.runtime.deviceInventoryProvider(inventoryRequest)).toEqual([]);
    expect((await owner.inspectFacts(device!)).operations.shutdownTarget.available).toBe(false);
  } finally {
    await registration.runtime.shutdown();
  }
});
