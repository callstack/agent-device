import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DeviceBindingRequest } from '@agent-device/contracts/platform-runtime';
import type { DeviceLease } from '@agent-device/contracts/device';
import {
  PLATFORM_RUNTIME_REASONS,
  providerRuntimeOwner,
  unavailableFact,
} from '@agent-device/contracts/platform-runtime';

const leaseProbe = vi.hoisted(() => ({
  registries: [] as import('../../resources/lease-registry.ts').LeaseRegistry[],
  store: undefined as import('../../core/session-store.ts').SessionStore | undefined,
}));
vi.mock('../../core/session-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/session-store.ts')>();
  return {
    ...actual,
    SessionStore: class extends actual.SessionStore {
      constructor(...args: ConstructorParameters<typeof actual.SessionStore>) {
        super(...args);
        leaseProbe.store = this;
      }
    },
  };
});
vi.mock('../../resources/lease-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../resources/lease-registry.ts')>();
  class RecordedLeaseRegistry extends actual.LeaseRegistry {
    constructor(...args: ConstructorParameters<typeof actual.LeaseRegistry>) {
      super(...args);
      leaseProbe.registries.push(this);
    }
  }
  return { ...actual, LeaseRegistry: RecordedLeaseRegistry };
});
import {
  applicationLifecycleResourceFixture,
  daemonRuntimeDepsFixture,
} from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { createLifecycleDeviceRuntimeGatewaySpies } from '../../__tests__/support/test-device-runtime-gateway.ts';
import { applicationLifecycleRuntimeFixture } from '../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import { makeAndroidSession, makeIosSession } from '../../__tests__/support/session-factories.ts';
import type { DaemonRuntimeDeps } from './daemon-runtime-deps.ts';
import type { RpcBody } from './http-server-session-lease-touch.fixtures.ts';
import { startDaemonRuntime } from './daemon-runtime.ts';
import {
  mkdtempForTestSync,
  createTestHostEnvironment,
  createUnavailableRuntimeFactsForTest,
} from '@agent-device/test-kit';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  leaseProbe.registries.length = 0;
  leaseProbe.store = undefined;
});

const providerLease = {
  leaseProvider: 'limrun',
  leaseBackend: 'ios-instance',
  tenantId: 'tenant-a',
  runId: 'run-1',
  deviceKey: 'ios:mobile:fixture',
  ttlMs: 100,
} as const;

async function startProviderDaemon(
  deps: Partial<DaemonRuntimeDeps>,
  inheritedLease?: DeviceLease,
  idleTimeoutMs = '0',
) {
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  const stateDir = mkdtempForTestSync('agent-device-provider-lease-end-');
  if (inheritedLease)
    fs.writeFileSync(
      `${stateDir}/live-provider-leases.json`,
      JSON.stringify({
        version: 1,
        leases: [inheritedLease],
      }),
    );
  const runtime = await startDaemonRuntime({
    composeDeps: daemonRuntimeDepsFixture({ providerRuntimeIds: ['limrun'], ...deps }),
    host: createTestHostEnvironment({
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_CLAIMS_DIR: `${stateDir}/claims`,
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: idleTimeoutMs,
        AGENT_DEVICE_LEASE_MIN_TTL_MS: '1',
      },
    }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
  });
  assert.ok(runtime && leaseProbe.store && leaseProbe.registries[0]);
  return { runtime, registry: leaseProbe.registries[0], store: leaseProbe.store, stateDir };
}

async function closeProviderDaemon(
  runtime: Awaited<ReturnType<typeof startProviderDaemon>>['runtime'],
) {
  const shutdown = runtime.close();
  await vi.advanceTimersByTimeAsync(30_000);
  return await shutdown;
}

async function leaseRpc(
  runtime: Awaited<ReturnType<typeof startProviderDaemon>>['runtime'],
  method: 'allocate' | 'heartbeat' | 'release' | 'close',
  params: Record<string, unknown> = {},
  positionals: string[] = [],
): Promise<RpcBody> {
  const scope = { ...providerLease, backend: providerLease.leaseBackend, ...params };
  const response = await fetch(`http://127.0.0.1:${runtime.httpPort}/rpc`, {
    method: 'POST',
    headers: {
      connection: 'close',
      authorization: `Bearer ${runtime.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: method,
      method: method === 'close' ? 'agent_device.command' : `agent_device.lease.${method}`,
      params:
        method === 'close'
          ? { session: 'leased', command: 'close', positionals, meta: scope }
          : { session: 'leased', ...scope },
    }),
  });
  return (await response.json()) as RpcBody;
}

test.each([false, true])(
  'expiry retires a disconnected provider session without rebinding its device (stored hints=%s)',
  async (storedHints) => {
    const release = vi.fn(async (_lease: DeviceLease) => ({ release: 'confirmed' as const }));
    const { gateway, bind } = createLifecycleDeviceRuntimeGatewaySpies();
    const { runtime, registry, store } = await startProviderDaemon({
      deviceRuntimeGateway: {
        ...gateway,
        applicationLifecycle: applicationLifecycleResourceFixture(),
        inspectFacts: async (device) =>
          createUnavailableRuntimeFactsForTest(
            device,
            providerRuntimeOwner('limrun', 'fixture'),
            unavailableFact(PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason),
          ),
      },
      leaseLifecycleProvider: {
        release,
      },
    });
    const lease = registry.allocateLease(providerLease);
    store.publish('leased', {
      ...makeIosSession('leased'),
      appBundleId: 'com.example.active',
      lease,
    });
    if (storedHints) store.setRuntimeHints('leased', { metroHost: 'dev.example' });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.get('leased')).toBeUndefined();
      expect(bind).not.toHaveBeenCalled();
      expect(release.mock.calls.map(([entry]) => entry.leaseId)).toEqual([lease.leaseId]);
      expect(registry.allocateLease({ ...providerLease, runId: 'run-2' }).leaseId).not.toBe(
        lease.leaseId,
      );
    } finally {
      await closeProviderDaemon(runtime);
    }
  },
);

test('expiry clears the hints for the app they were set for once across cleanup retries, then the idle daemon exits', async () => {
  const release = vi.fn(async (_lease: DeviceLease) => ({ release: 'confirmed' as const }));
  const clearRuntimeHints = vi.fn(async () => {});
  const { gateway, bind } = createLifecycleDeviceRuntimeGatewaySpies(async (device, signal) => ({
    ...(await applicationLifecycleRuntimeFixture(device, signal)),
    clearRuntimeHints,
  }));
  const bindRuntime = bind.getMockImplementation()!;
  bind.mockImplementationOnce(async (input) => ({
    ...(await bindRuntime(input)),
    [Symbol.asyncDispose]: async () => {
      throw new Error('binding disposal failed');
    },
  }));
  const { runtime, registry, store } = await startProviderDaemon(
    {
      deviceRuntimeGateway: {
        ...gateway,
        applicationLifecycle: applicationLifecycleResourceFixture(),
      },
      leaseLifecycleProvider: { release },
    },
    undefined,
    '60000',
  );
  const exited = vi.fn();
  void runtime.closed.then(exited);
  const lease = registry.allocateLease(providerLease);
  store.publish('leased', {
    ...makeIosSession('leased'),
    appBundleId: 'com.example.active',
    lease,
  });
  store.setRuntimeHints(
    'leased',
    { metroHost: 'scoped.example', metroPort: 8082 },
    'com.example.bound',
  );
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(release.mock.calls.map(([entry]) => entry.leaseId)).toEqual([lease.leaseId]);
    expect(clearRuntimeHints).toHaveBeenCalledExactlyOnceWith({
      appId: 'com.example.bound',
      values: { metroHost: 'scoped.example', metroPort: '8082' },
      endingSession: true,
    });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(exited).toHaveBeenCalledOnce();
  } finally {
    await closeProviderDaemon(runtime);
  }
});

test('close retires a disconnected ADC lease through release-only facts without binding local Android', async () => {
  const owner = providerRuntimeOwner('adc', 'fixture');
  const device: DeviceInfo = {
    id: 'adc-fixture',
    name: 'ADC fixture',
    platform: 'android',
    kind: 'device',
    target: 'mobile',
  };
  const available = { available: true } as const;
  const unavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason);
  const facts = (target: DeviceInfo) => {
    const base = createUnavailableRuntimeFactsForTest(target, owner, unavailable);
    return {
      ...base,
      operations: {
        ...base.operations,
        closeApplication: available,
        finalizeApplicationClose: available,
      },
    };
  };
  const release = vi.fn(async (_lease: DeviceLease) => ({ release: 'confirmed' as const }));
  const closeApplication = vi.fn(async () => {});
  const finalizeApplicationClose = vi.fn(async () => {});
  const localBind = vi.fn(() => {
    throw new Error('Local Android must not bind the ADC device');
  });
  const bind = vi.fn(async (request: DeviceBindingRequest) => {
    if (request.device.id !== device.id) return localBind();
    return {
      owner,
      device: request.device,
      facts: facts(request.device),
      operations: { closeApplication, finalizeApplicationClose },
      [Symbol.asyncDispose]: async () => {},
    };
  });
  const { runtime, registry, store } = await startProviderDaemon({
    providerRuntimeIds: ['adc'],
    deviceRuntimeGateway: {
      applicationLifecycle: applicationLifecycleResourceFixture(),
      inspectFacts: async (target) => facts(target),
      bind,
      shutdown: async () => {},
    },
    leaseLifecycleProvider: { release },
  });
  const adcScope = {
    ...providerLease,
    leaseProvider: 'adc',
    leaseBackend: 'android-instance',
    deviceKey: 'android:mobile:adc-fixture',
  } as const;
  const lease = registry.allocateLease(adcScope);
  store.publish(
    'leased',
    makeAndroidSession('leased', { device, appBundleId: 'com.example.active', lease }),
  );
  try {
    const result = await leaseRpc(runtime, 'close', {
      ...adcScope,
      backend: adcScope.leaseBackend,
      leaseId: lease.leaseId,
    });
    expect(result.result?.ok, JSON.stringify(result)).toBe(true);
    expect(store.get('leased')).toBeUndefined();
    expect(release.mock.calls.map(([entry]) => entry.leaseId)).toEqual([lease.leaseId]);
    expect(closeApplication).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ endingSession: true }),
    );
    expect(localBind).not.toHaveBeenCalled();
    expect(bind).toHaveBeenCalled();
  } finally {
    await closeProviderDaemon(runtime);
  }
});

test('a close of a named app that the provider refuses for now keeps the session and its lease', async () => {
  const owner = providerRuntimeOwner('adc', 'fixture');
  const device: DeviceInfo = {
    id: 'adc-fixture',
    name: 'ADC fixture',
    platform: 'android',
    kind: 'device',
    target: 'mobile',
  };
  const available = { available: true } as const;
  const unavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason);
  const base = createUnavailableRuntimeFactsForTest(device, owner, unavailable);
  const facts = {
    ...base,
    operations: {
      ...base.operations,
      closeApplication: available,
      finalizeApplicationClose: available,
      ensureReady: available,
    },
  };
  const release = vi.fn(async (_lease: DeviceLease) => ({ release: 'confirmed' as const }));
  const closeApplication = vi.fn(async () => {});
  const finalizeApplicationClose = vi.fn(async () => {});
  const ensureReady = vi
    .fn(async () => device)
    .mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'The connection dropped.', {
        reason: 'adc-tunnel-reconnecting',
      }),
    );
  const { runtime, registry, store } = await startProviderDaemon({
    providerRuntimeIds: ['adc'],
    deviceRuntimeGateway: {
      applicationLifecycle: applicationLifecycleResourceFixture(),
      inspectFacts: async () => facts,
      bind: async () => ({
        owner,
        device,
        facts,
        operations: { closeApplication, finalizeApplicationClose, ensureReady },
        [Symbol.asyncDispose]: async () => {},
      }),
      shutdown: async () => {},
    },
    leaseLifecycleProvider: { release },
  });
  const adcScope = {
    ...providerLease,
    leaseProvider: 'adc',
    leaseBackend: 'android-instance',
    deviceKey: 'android:mobile:adc-fixture',
  } as const;
  const lease = registry.allocateLease(adcScope);
  const session = makeAndroidSession('leased', { device, appBundleId: 'com.example.app', lease });
  store.publish('leased', session);
  const close = async () =>
    await leaseRpc(
      runtime,
      'close',
      { ...adcScope, backend: adcScope.leaseBackend, leaseId: lease.leaseId },
      ['com.android.settings'],
    );
  try {
    const refused = await close();
    expect(JSON.stringify(refused)).toContain('adc-tunnel-reconnecting');
    expect(store.get('leased')).toMatchObject({ appBundleId: 'com.example.app' });
    expect(closeApplication).not.toHaveBeenCalled();
    expect(finalizeApplicationClose).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    const closed = await close();
    expect(closed.result?.ok, JSON.stringify(closed)).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await closeProviderDaemon(runtime);
  }
});
