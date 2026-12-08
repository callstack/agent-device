import { expect, test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createLimrunRuntime } from './runtime.ts';
import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import { unusedLimrunRuntimeHost } from './runtime.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

const state = vi.hoisted(() => ({
  onInspectionEvent: undefined as ((event: unknown) => void) | undefined,
}));

vi.mock('@limrun/api', () => ({
  default: class MockLimrun {
    readonly iosInstances = { create: vi.fn(), list: vi.fn(), delete: vi.fn() };
    readonly androidInstances = {
      create: async () => ({
        metadata: { id: 'android-instance-1' },
        status: {
          token: 'instance-token',
          apiUrl: 'https://android.example',
          adbWebSocketUrl: 'wss://adb.example',
        },
      }),
      list: vi.fn(async () => ({ getPaginatedItems: () => [] })),
      delete: vi.fn(async () => undefined),
    };
    readonly assets = { list: vi.fn(async () => []) };
  },
}));

vi.mock('@limrun/api/instance-client', () => ({
  createInstanceClient: vi.fn(async () => ({
    disconnect: () => {},
    keepAlive: () => {},
    startAdbTunnel: vi.fn(async () => ({
      address: { address: '127.0.0.1', port: 62001 },
      close: () => {},
    })),
    startTunnel: vi.fn(async (options: { onInspectionEvent: (event: unknown) => void }) => {
      state.onInspectionEvent = options.onInspectionEvent;
      return { tunnelId: 't1', selectors: [], close: () => {} };
    }),
    getTunnelStatus: vi.fn(async () => ({})),
  })),
}));

const lease: DeviceLease = {
  leaseId: 'lease-capture-dump',
  tenantId: 'team-a',
  runId: 'run-a',
  backend: 'android-instance',
  leaseProvider: 'limrun',
  createdAt: 1,
  heartbeatAt: 1,
  expiresAt: 60_001,
};

test('network dump serves the live capture of its lease until the lease is released', async () => {
  const stub = stubLimrunRuntimeDependencies();
  const registration = createLimrunRuntime(
    {
      apiKey: 'lim_test_key',
      runtimeInstance: 'test-instance',
      networkHarDir: mkdtempForTestSync('limrun-har-dump-'),
    },
    { ...stub, android: { ...stub.android, createInteractor: () => ({}) as Interactor } },
    { includePlatformModule: true },
  );
  const { runtime } = registration;
  const owner = await registration.platformModule.loadRuntime(unusedLimrunRuntimeHost());
  const dumpSource = async (device: DeviceInfo) => {
    const binding = await owner.bind({
      device,
      intent: { kind: 'exact-owner', owner: owner.owner, fence: { token: 'fence', generation: 1 } },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    const result = await binding.operations.networkDump?.({
      sessionId: 'session',
      maxEntries: 25,
      include: 'summary',
      maxPayloadChars: 2048,
      maxScanLines: 4000,
    });
    return result?.source === 'provider'
      ? result.entries.map((entry) => entry.url)
      : result?.source;
  };
  try {
    const device = (await runtime.leaseLifecycle.allocate?.(lease))?.device as DeviceInfo;
    // Before a capture is asked for, the dump reads the session app log.
    expect(await dumpSource(device)).toBe('app-log');

    await runtime.leaseLifecycle.allocate?.(lease, { flags: { providerNetworkLogs: true } });
    state.onInspectionEvent?.({
      type: 'complete',
      sequence: 1,
      requestId: 'r1',
      data: {
        startedDateTime: new Date(0).toISOString(),
        time: 0,
        request: {
          method: 'GET',
          url: 'https://api.example.com/items?token=t1',
          httpVersion: 'HTTP/1.1',
          headers: [],
          cookies: [],
          queryString: [{ name: 'token', value: 't1' }],
          headersSize: -1,
          bodySize: 0,
        },
        response: {
          status: 200,
          statusText: 'OK',
          httpVersion: 'HTTP/1.1',
          headers: [],
          cookies: [],
          content: { size: 0, mimeType: 'application/json' },
          redirectURL: '',
          headersSize: -1,
          bodySize: 0,
        },
        cache: {},
        timings: { send: 0, wait: 0, receive: 0 },
        _limrun: { tunnelId: 't1', selectorId: 's1' },
      },
    });
    expect(await dumpSource(device)).toEqual(['https://api.example.com/items?token=[REDACTED]']);

    await runtime.leaseLifecycle.release?.(lease);
    // A released lease binds recovery operations only, so no dump reads a capture that has ended.
    expect(await dumpSource(device)).toBeUndefined();
  } finally {
    await runtime.shutdown();
  }
});
