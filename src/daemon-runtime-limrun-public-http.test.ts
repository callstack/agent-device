import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { startDaemonRuntime } from '@agent-device/daemon';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { createLimrunRuntime } from '@agent-device/limrun/runtime';
import {
  DAEMON_HTTP_NETWORK_ACCESS_HEADER,
  DAEMON_HTTP_PUBLIC_NETWORK_ACCESS,
} from '@agent-device/contracts/daemon-http';
import { createDaemonRuntimeDeps } from './daemon-composition.ts';
import { limrunTestDependencies } from './platform-runtime-gateway.fixtures.ts';
import type { ProviderRuntimeComposition } from './provider-device-runtimes.ts';

const limrunIo = vi.hoisted(() => ({
  listAssets: vi.fn(),
  createAndroidInstance: vi.fn(),
  createIosInstance: vi.fn(),
  deleteIosInstance: vi.fn(),
  listIosInstances: vi.fn(),
}));
const rootPorts = vi.hoisted(() => {
  const applicationLifecycle = {
    recoverStartupResources: vi.fn(async () => {}),
    detachForDaemonShutdown: vi.fn(async () => []),
    finalizeDaemonShutdown: vi.fn(async () => []),
  };
  return {
    providerComposition:
      vi.fn<
        () => Promise<
          Pick<
            ProviderRuntimeComposition,
            'runtimes' | 'platformModules' | 'platforms' | 'inventory' | 'shutdown'
          >
        >
      >(),
    createPlatformRuntimeGateway: vi.fn(() => ({
      applicationLifecycle,
      inspectFacts: async () => {
        throw new Error('unused');
      },
      bind: async () => {
        throw new Error('unused');
      },
      shutdown: vi.fn(async () => {}),
    })),
    createPlatformDeviceInventoryGateways: vi.fn(async () => ({})),
    createRequestPlatformProviders: vi.fn(() => ({
      run: async (_context: unknown, task: () => Promise<unknown>) => await task(),
    })),
    applicationLifecycle,
  };
});

vi.mock('@limrun/api', () => ({
  default: class MockLimrun {
    readonly assets = { list: limrunIo.listAssets };
    readonly androidInstances = {
      create: limrunIo.createAndroidInstance,
      delete: vi.fn(),
      list: vi.fn(),
    };
    readonly iosInstances = {
      create: limrunIo.createIosInstance,
      delete: limrunIo.deleteIosInstance,
      list: limrunIo.listIosInstances,
    };
  },
}));

vi.mock('@limrun/api/ios-client', () => ({
  createInstanceClient: async () => ({
    deviceInfo: { model: 'iPhone', osVersion: '18.0' },
    disconnect: () => {},
  }),
}));

vi.mock('./platform-runtime.ts', () => ({
  androidObservation: {},
  createPlatformRuntimeGateway: rootPorts.createPlatformRuntimeGateway,
  createPlatformDeviceInventoryGateways: rootPorts.createPlatformDeviceInventoryGateways,
  createRequestPlatformProviders: rootPorts.createRequestPlatformProviders,
  // The fixture builds its Limrun Android adapter from the real host capabilities, which load this.
  getAndroidAppStateWithAdb: vi.fn(),
}));

vi.mock('./provider-device-runtimes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./provider-device-runtimes.ts')>();
  return {
    ...actual,
    createDaemonProviderRuntimeComposition: rootPorts.providerComposition,
  };
});

test('public HTTP rejects Limrun uploaded-app listing and allocation before provider I/O', async () => {
  const stateDir = mkdtempForTestSync('agent-device-limrun-http-access-');
  const paths = resolveDaemonPaths(stateDir);
  const limrun = createLimrunRuntime(
    { apiKey: 'lim_test_key', runtimeInstance: 'http-access-test' },
    limrunTestDependencies,
  );
  rootPorts.providerComposition.mockResolvedValue({
    runtimes: [limrun],
    platformModules: [],
    platforms: [],
    inventory: [],
    shutdown: async () => {
      await limrun.shutdown();
      return [];
    },
  });
  let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;

  try {
    runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
          LIM_ANDROID_INSTANCE_URL: 'https://region.limrun.example/v1/android_test/api',
          LIM_ANDROID_INSTANCE_TOKEN: 'lim-test-token',
          LIM_ANDROID_INSTANCE_ADB_URL: 'https://region.limrun.example/v1/android_test/adb',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    const activeRuntime = runtime;
    if (!activeRuntime?.httpPort) throw new Error('HTTP daemon runtime did not start');
    limrunIo.listAssets.mockClear();
    limrunIo.createAndroidInstance.mockClear();

    const callRpc = async (payload: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${activeRuntime.httpPort}/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${activeRuntime.token}`,
          'content-type': 'application/json',
          [DAEMON_HTTP_NETWORK_ACCESS_HEADER]: DAEMON_HTTP_PUBLIC_NETWORK_ACCESS,
        },
        body: JSON.stringify(payload),
      });
      return (await response.json()) as { error?: { data?: { code?: string } } };
    };

    const apps = await callRpc({
      jsonrpc: '2.0',
      id: 'limrun-public-apps',
      method: 'agent_device.command',
      params: {
        command: 'apps',
        positionals: [],
        flags: { platform: 'android', leaseProvider: 'limrun' },
      },
    });
    const allocation = await callRpc({
      jsonrpc: '2.0',
      id: 'limrun-public-allocation',
      method: 'agent_device.lease.allocate',
      params: {
        session: 'agent-a',
        tenantId: 'tenant-a',
        runId: 'run-a',
        backend: 'android-instance',
        leaseProvider: 'limrun',
        providerApp: 'Example.apk',
      },
    });

    assert.equal(apps.error?.data?.code, 'UNAUTHORIZED');
    assert.equal(allocation.error?.data?.code, 'UNAUTHORIZED');
    assert.equal(limrunIo.listAssets.mock.calls.length, 0);
    assert.equal(limrunIo.createAndroidInstance.mock.calls.length, 0);
    assert.equal(rootPorts.providerComposition.mock.calls.length, 1);
    assert.equal(rootPorts.createPlatformRuntimeGateway.mock.calls.length, 1);
    assert.equal(rootPorts.createPlatformDeviceInventoryGateways.mock.calls.length, 1);
    assert.equal(rootPorts.createRequestPlatformProviders.mock.calls.length, 1);
    assert.equal(rootPorts.applicationLifecycle.recoverStartupResources.mock.calls.length, 1);
  } finally {
    await runtime?.close();
    await limrun.shutdown();
    fs.rmSync(paths.baseDir, { recursive: true, force: true });
    if (runtime)
      assert.equal(rootPorts.applicationLifecycle.finalizeDaemonShutdown.mock.calls.length, 1);
  }
});

test.each(['failed allocation', 'late success after cancellation'] as const)(
  'Limrun keeps an unresolved rental fenced after %s',
  async (scenario) => {
    const stateDir = mkdtempForTestSync('agent-device-limrun-allocation-fence-');
    const limrun = createLimrunRuntime(
      { apiKey: 'lim_test_key', runtimeInstance: 'allocation-fence' },
      limrunTestDependencies,
    );
    rootPorts.providerComposition.mockResolvedValue({
      runtimes: [limrun],
      platformModules: [],
      platforms: [],
      inventory: [],
      shutdown: async () => {
        await limrun.shutdown();
        return [];
      },
    });
    const controller = new AbortController();
    const canceled = Promise.withResolvers<void>();
    const releaseSettled = Promise.withResolvers<void>();
    const allocateProvider = limrun.leaseLifecycle.allocate!;
    const releaseProvider = limrun.leaseLifecycle.release!;
    vi.spyOn(limrun.leaseLifecycle, 'allocate').mockImplementation((lease, context) => {
      context?.signal?.addEventListener('abort', () => canceled.resolve(), { once: true });
      return allocateProvider(lease, context);
    });
    vi.spyOn(limrun.leaseLifecycle, 'release').mockImplementation(async (lease, context) => {
      try {
        return await releaseProvider(lease, context);
      } finally {
        releaseSettled.resolve();
      }
    });
    const createEntered = Promise.withResolvers<void>();
    const finishCreate = Promise.withResolvers<void>();
    const deleteEntered = Promise.withResolvers<void>();
    const finishDelete = Promise.withResolvers<void>();
    limrunIo.createIosInstance.mockReset().mockImplementationOnce(async () => {
      createEntered.resolve();
      await finishCreate.promise;
      return {
        metadata: { id: 'exact-rental' },
        status:
          scenario === 'failed allocation'
            ? {}
            : {
                apiUrl: 'https://region.limrun.example/v1/ios_test/api',
                token: 'lim-test-token',
              },
      };
    });
    limrunIo.deleteIosInstance.mockReset().mockImplementation(async () => {
      deleteEntered.resolve();
      await finishDelete.promise;
      throw new Error('provider delete unreachable');
    });
    const runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    assert.ok(runtime?.httpPort);
    const allocate = async (id: string, runId: string, signal?: AbortSignal) => {
      const response = await fetch(`http://127.0.0.1:${runtime.httpPort}/rpc`, {
        method: 'POST',
        signal,
        headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'agent_device.lease.allocate',
          params: {
            session: 'agent-a',
            tenantId: 'tenant-a',
            runId,
            backend: 'ios-instance',
            leaseProvider: 'limrun',
            deviceKey: 'ios:mobile:allocation-fence',
          },
        }),
      });
      return (await response.json()) as {
        error?: { data?: { code?: string; details?: Record<string, unknown> } };
      };
    };
    const attempt = allocate('initial-allocation', 'run-a', controller.signal);
    void attempt.catch(() => undefined);
    try {
      await Promise.race([createEntered.promise, attempt]);
      if (scenario === 'late success after cancellation') {
        controller.abort();
        await canceled.promise;
      }
      finishCreate.resolve();
      await deleteEntered.promise;
      assert.equal((await allocate('overlap-pending', 'run-b')).error?.data?.code, 'DEVICE_IN_USE');
      finishDelete.resolve();
      if (scenario === 'late success after cancellation') {
        await assert.rejects(attempt, { name: 'AbortError' });
        await releaseSettled.promise;
      } else {
        assert.ok((await attempt).error);
      }
      const refused = await allocate('overlap-unknown', 'run-b');
      assert.equal(refused.error?.data?.code, 'DEVICE_IN_USE');
      assert.equal(refused.error?.data?.details?.releaseReason, 'provider-release-unconfirmed');
      assert.equal(limrunIo.createIosInstance.mock.calls.length, 1);
      assert.ok(limrunIo.deleteIosInstance.mock.calls.every(([id]) => id === 'exact-rental'));
    } finally {
      finishCreate.resolve();
      finishDelete.resolve();
      limrunIo.deleteIosInstance.mockResolvedValue(undefined);
      await runtime.close();
    }
  },
);
