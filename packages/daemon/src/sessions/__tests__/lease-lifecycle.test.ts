import fs from 'node:fs';
import type { CloudArtifactsResult } from '@agent-device/contracts/observability';
import { bindTestCommandHost } from '@agent-device/test-kit';
import { test, expect, vi } from 'vitest';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  admitRequestLeaseForLockedScope,
  releaseExpiredProviderLease,
  releaseSessionLease,
} from '../lease-lifecycle.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';

bindTestCommandHost();

vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic: vi.fn() };
});

test('admitRequestLeaseForLockedScope heartbeats and stores admitted lease on the request', () => {
  let now = 1_000;
  const sessionStore = makeSessionStore('agent-device-lease-lifecycle-');
  const leaseRegistry = new LeaseRegistry({ now: () => now });
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    deviceKey: 'ios:SIM-001',
    clientId: 'client-a',
  });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
        leaseProvider: lease.leaseProvider,
        deviceKey: lease.deviceKey,
        clientId: lease.clientId,
      },
    }),
  );
  now = 2_000;

  const req = admitRequestLeaseForLockedScope({
    env: process.env,
    req: makeRequest({ command: 'snapshot', meta: { leaseId: lease.leaseId } }),
    session: sessionStore.get('default'),
    leaseRegistry,
  });

  expect(req.internal?.admittedLease?.leaseId).toBe(lease.leaseId);
  expect(req.internal?.admittedLease?.heartbeatAt).toBe(2_000);
  // Renewal is for the window the lease carries — the registry default here, since this client
  // named none — not the proxy-specific default admission used to name on every request (#2946).
  expect(leaseRegistry.listActiveLeases()[0]?.expiresAt).toBe(62_000);
});

test('admitRequestLeaseForLockedScope renews no session for a command that ignores the session lease', () => {
  const sessionStore = makeSessionStore('agent-device-lease-lifecycle-');
  const leaseRegistry = new LeaseRegistry();
  const own = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-b' });
  const sessionLease = {
    leaseId: 'a'.repeat(32),
    tenantId: 'tenant-a',
    runId: 'run-a',
    backend: 'macos-app',
  } as const;
  sessionStore.publish('default', makeIosSession('default', { lease: sessionLease }));

  const req = admitRequestLeaseForLockedScope({
    env: process.env,
    req: makeRequest({
      command: 'devices',
      meta: { leaseId: own.leaseId, tenantId: 'tenant-a', runId: 'run-b' },
    }),
    session: sessionStore.get('default'),
    leaseRegistry,
  });

  // The addressed app lease still makes `devices` need a lease; it is admitted under its own.
  expect(req.internal?.admittedLease?.leaseId).toBe(own.leaseId);
  expect(sessionStore.get('default')?.lease).toEqual(sessionLease);
});

test('releaseSessionLease releases with the stored session owner scope', async () => {
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseBackend: 'ios-instance',
    leaseProvider: 'proxy',
    deviceKey: 'ios:SIM-001',
    clientId: 'client-a',
  });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
      leaseProvider: lease.leaseProvider,
      deviceKey: lease.deviceKey,
      clientId: lease.clientId,
    },
  });

  const released = await releaseSessionLease({
    req: makeRequest({ command: 'close' }),
    session,
    leaseRegistry,
    leaseLifecycleProvider: {
      release: async (lease) => ({
        release: 'confirmed',
        provider: { provider: lease.leaseProvider },
      }),
    },
  });

  expect(leaseRegistry.listActiveLeases()).toHaveLength(0);
  expect(released).toEqual({ endedLeaseId: lease.leaseId, providerData: { provider: 'proxy' } });
});

test.each([
  { client: 'remote', internal: { publicNetworkOnly: true as const }, writes: 1 },
  { client: 'local', internal: {}, writes: 0 },
])('a $client close prepares $writes downloads', async ({ internal, writes }) => {
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseBackend: 'ios-instance',
    leaseProvider: 'limrun',
  });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
      leaseProvider: lease.leaseProvider,
    },
  });
  const write = vi.fn(async (destination: string) => fs.writeFileSync(destination, '{}'));

  const { providerData } = await releaseSessionLease({
    req: { ...makeRequest({ command: 'close' }), internal },
    session,
    leaseRegistry,
    leaseLifecycleProvider: {
      release: async () => ({
        release: 'confirmed',
        provider: {
          cloudArtifacts: {
            provider: 'limrun',
            status: 'ready',
            cloudArtifacts: [{ provider: 'limrun', kind: 'network', name: 'HAR', url: '/a.har' }],
          },
        },
        download: { kind: 'network', fileName: 'network.har', write },
      }),
    },
  });

  expect(write).toHaveBeenCalledTimes(writes);
  const listed = providerData?.cloudArtifacts as CloudArtifactsResult | undefined;
  expect(listed?.cloudArtifacts).toHaveLength(1);
  expect(listed?.cloudArtifacts.filter(({ artifactId }) => artifactId)).toHaveLength(writes);
});

test('releaseSessionLease leaves a retainOnClose lease and its provider device alone', async () => {
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    clientId: 'client-a',
    retainOnClose: true,
  });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
      clientId: lease.clientId,
    },
  });
  const release = vi.fn(async () => ({
    release: 'confirmed' as const,
    provider: { released: true },
  }));

  const retained = await releaseSessionLease({
    req: makeRequest({ command: 'close' }),
    session,
    leaseRegistry,
    leaseLifecycleProvider: { release },
  });

  expect(retained).toEqual({});
  expect(release).not.toHaveBeenCalled();
  expect(leaseRegistry.listActiveLeases()).toHaveLength(1);
  expect(vi.mocked(emitDiagnostic)).toHaveBeenCalledWith({
    level: 'info',
    phase: 'session_lease_released',
    data: { session: 'default', leaseId: lease.leaseId, released: false, retained: true },
  });
});

test('releaseSessionLease ends no lease for a session that holds none', async () => {
  const release = vi.fn(async () => ({
    release: 'confirmed' as const,
    provider: { released: true },
  }));

  const outcome = await releaseSessionLease({
    req: makeRequest({ command: 'close' }),
    session: makeIosSession('default'),
    leaseRegistry: new LeaseRegistry(),
    leaseLifecycleProvider: { release },
  });

  expect(outcome).toEqual({});
  expect(release).not.toHaveBeenCalled();
});

test('releaseSessionLease retains provider session ownership for artifact lookup', async () => {
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseBackend: 'android-instance',
    leaseProvider: 'browserstack',
  });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
      leaseProvider: lease.leaseProvider,
    },
  });

  await releaseSessionLease({
    req: makeRequest({ command: 'close' }),
    session,
    leaseRegistry,
    leaseLifecycleProvider: {
      release: async () => ({
        release: 'confirmed',
        provider: { providerSessionId: 'bs-session-1' },
      }),
    },
  });

  expect(
    leaseRegistry.resolveProviderSession({
      provider: 'browserstack',
      providerSessionId: 'bs-session-1',
      tenantId: 'tenant-a',
    }),
  ).toMatchObject({ leaseId: lease.leaseId, tenantId: 'tenant-a' });
});

test('releaseExpiredProviderLease releases a provider-owned lease without a session', async () => {
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'limrun',
  });
  const recover = vi.fn(async () => undefined);

  await releaseExpiredProviderLease(recover, lease);

  expect(recover).toHaveBeenCalledWith(lease);
});

test('releaseSessionLease keeps the local lease when the provider release fails', async () => {
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseBackend: 'ios-instance',
    leaseProvider: 'proxy',
    deviceKey: 'ios:SIM-001',
    clientId: 'client-a',
  });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
      leaseProvider: lease.leaseProvider,
      deviceKey: lease.deviceKey,
      clientId: lease.clientId,
    },
  });

  await expect(
    releaseSessionLease({
      req: makeRequest({ command: 'close' }),
      session,
      leaseRegistry,
      leaseLifecycleProvider: {
        release: async () => {
          throw new Error('provider unavailable');
        },
      },
    }),
  ).rejects.toThrow('provider unavailable');

  expect(leaseRegistry.isLeaseEndPending(lease.leaseId)).toBe(true);
});

function makeRequest(overrides: Partial<DaemonRequest> = {}): DaemonRequest {
  return {
    token: 'token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    flags: {},
    ...overrides,
  };
}
