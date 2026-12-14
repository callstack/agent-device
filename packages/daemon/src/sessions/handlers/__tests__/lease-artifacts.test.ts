import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  CloudArtifactsQuery,
  DaemonArtifactInventoryEntry,
} from '@agent-device/contracts/observability';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeviceLease,
  LeaseLifecycleContext,
  ProducerOutputs,
  ProviderLeaseRelease,
} from '@agent-device/contracts/device';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { handleLeaseCommands } from '../lease.ts';
import { LeaseRegistry } from '../../../resources/lease-registry.ts';
import { createLeaseProducerOutputs } from '../../../resources/producer-outputs.ts';

const CLOUD_PROVIDER = 'fake-cloud';

test('artifacts refuses foreign and unknown provider session ids before cloud dispatch', async () => {
  const world = createWorld();
  await allocateLease(world, 'tenant-a', 'run-a');

  await assertProviderSessionNotOwned(world, {
    tenantId: 'tenant-b',
    runId: 'run-b',
    providerSessionId: 'session-tenant-a',
  });
  await assertProviderSessionNotOwned(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'session-never-issued',
  });
  await assertProviderSessionNotOwned(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    leaseProvider: 'other-cloud',
    providerSessionId: 'session-tenant-a',
  });

  assert.deepEqual(world.providerCalls, []);
});

test('artifacts lists an owned active and recently released provider session', async () => {
  const world = createWorld();
  const lease = await allocateLease(world, 'tenant-a', 'run-a');

  await assert.rejects(
    () =>
      listArtifacts(world, {
        tenantId: 'tenant-a',
        runId: 'run-a',
        providerSessionId: 'session-tenant-a',
      }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'UNAUTHORIZED' &&
      error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
      error.details?.field === 'leaseId',
  );
  assert.deepEqual(world.providerCalls, []);

  const active = await listArtifacts(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'session-tenant-a',
    leaseId: lease.leaseId,
  });
  assert.equal(active.ok, true);
  assert.deepEqual(world.providerCalls, [
    {
      provider: CLOUD_PROVIDER,
      leaseId: lease.leaseId,
      providerSessionId: 'session-tenant-a',
    },
  ]);

  await releaseLease(world, lease);
  world.providerCalls.length = 0;

  const released = await listArtifacts(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'session-tenant-a',
  });
  assert.equal(released.ok, true);
  assert.deepEqual(world.providerCalls, [
    {
      provider: CLOUD_PROVIDER,
      leaseId: lease.leaseId,
      providerSessionId: 'session-tenant-a',
    },
  ]);
});

test.each([
  ['runId', { runId: 'run-other' }],
  ['leaseBackend', { leaseBackend: 'macos-app' }],
] as const)(
  'artifacts refuses an active provider session lookup whose %s differs from the lease',
  async (field, label) => {
    const world = createWorld();
    const lease = await allocateLease(world, 'tenant-a', 'run-a');

    await assert.rejects(
      () =>
        listArtifacts(world, {
          tenantId: 'tenant-a',
          runId: 'run-a',
          providerSessionId: 'session-tenant-a',
          leaseId: lease.leaseId,
          ...label,
        }),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
        error.details?.field === field,
    );
    assert.deepEqual(world.providerCalls, []);
  },
);

test('artifacts by an active lease id checks its labels before provider dispatch', async () => {
  const world = createWorld();
  const lease = await allocateLease(world, 'tenant-a', 'run-a');

  await assert.rejects(
    () =>
      listArtifacts(world, { tenantId: 'tenant-a', runId: 'run-other', leaseId: lease.leaseId }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
      error.details?.field === 'runId',
  );
  assert.deepEqual(world.providerCalls, []);
});

test.each([
  ['a run id flag', { runId: 'run-other' }, 'runId'],
  [
    'a provider flag alias',
    { leaseProvider: CLOUD_PROVIDER, provider: 'other-cloud' },
    'leaseProvider',
  ],
] as const)(
  'artifacts by an active lease id compares %s that the owner meta hides',
  async (_label, flags, field) => {
    const world = createWorld();
    const lease = await allocateLease(world, 'tenant-a', 'run-a');
    const owner = { tenantId: 'tenant-a', runId: 'run-a', leaseId: lease.leaseId };

    await assert.rejects(
      () => listArtifacts(world, { ...owner, flags }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'UNAUTHORIZED' &&
        error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
        error.details?.field === field,
    );
    assert.deepEqual(world.providerCalls, []);

    const listed = await listArtifacts(world, {
      ...owner,
      flags: { runId: 'run-a', provider: CLOUD_PROVIDER },
    });
    assert.equal(listed.ok, true);
    assert.equal(world.providerCalls.length, 1);
  },
);

test('artifacts with an active lease id checks the tenant before the tenant-filtered lookup and accepts canonical spellings', async () => {
  const world = createWorld();
  const lease = await allocateLease(world, 'tenant-a', 'run-a');

  await assert.rejects(
    () =>
      listArtifacts(world, {
        tenantId: 'tenant-b',
        runId: 'run-a',
        providerSessionId: 'session-tenant-a',
        leaseId: lease.leaseId,
      }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
      error.details?.field === 'tenantId',
  );

  const padded = await listArtifacts(world, {
    tenantId: ' tenant-a ',
    runId: 'run-a',
    providerSessionId: 'session-tenant-a',
    leaseId: ` ${lease.leaseId.toUpperCase()} `,
  });
  assert.equal(padded.ok, true);
  assert.equal(world.providerCalls.at(-1)?.leaseId, lease.leaseId);
});

test('artifacts refuses a released provider session after the retention window', async () => {
  let now = 1_000;
  const world = createWorld({
    now: () => now,
    providerSessionRetentionMs: 100,
  });
  const lease = await allocateLease(world, 'tenant-a', 'run-a');

  await releaseLease(world, lease);
  now = 1_050;
  const retained = await listArtifacts(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'session-tenant-a',
  });
  assert.equal(retained.ok, true);

  world.providerCalls.length = 0;
  now = 1_101;
  await assertProviderSessionNotOwned(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'session-tenant-a',
  });
  assert.deepEqual(world.providerCalls, []);
});

test('artifacts refuses an expired provider session after retention before lazy cleanup', async () => {
  let now = 1_000;
  const world = createWorld({
    now: () => now,
    defaultLeaseTtlMs: 100,
    minLeaseTtlMs: 1,
    maxLeaseTtlMs: 100,
    providerSessionRetentionMs: 50,
  });
  const lease = await allocateLease(world, 'tenant-a', 'run-a');

  now = lease.expiresAt + 51;
  await assertProviderSessionNotOwned(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'session-tenant-a',
  });
  assert.deepEqual(world.providerCalls, []);
});

test('artifacts lists a provider session whose allocation outlasted the lease TTL', async () => {
  let now = 1_000;
  const world = createWorld({
    now: () => now,
    defaultLeaseTtlMs: 100,
    minLeaseTtlMs: 1,
    maxLeaseTtlMs: 100,
    providerSessionRetentionMs: 50,
  });
  world.lifecycle.allocate = async (lease) => {
    now = lease.expiresAt + 51;
    return { providerSessionId: 'slow-allocation-session' };
  };

  const lease = await allocateLease(world, 'tenant-a', 'run-a');
  const listed = await listArtifacts(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'slow-allocation-session',
    leaseId: lease.leaseId,
  });
  assert.equal(listed.ok, true);
});

test('artifacts refuses a provider session returned after a canceled allocation outlived retention', async () => {
  let now = 1_000;
  const world = createWorld({
    now: () => now,
    defaultLeaseTtlMs: 100,
    minLeaseTtlMs: 1,
    maxLeaseTtlMs: 100,
    providerSessionRetentionMs: 50,
  });
  const requestId = 'late-canceled-allocation';
  world.lifecycle.allocate = async (lease) => {
    markRequestCanceled(requestId);
    now = lease.expiresAt + 51;
    return { providerSessionId: 'late-allocation-session' };
  };

  try {
    await assert.rejects(
      handleLeaseCommands({
        host: createTestHostEnvironment(),
        req: leaseRequest('lease_allocate', {
          requestId,
          tenantId: 'tenant-a',
          runId: 'run-a',
          leaseBackend: 'android-instance',
          leaseProvider: CLOUD_PROVIDER,
        }),
        sessionName: 'artifact-test',
        sessionStore: world.sessionStore,
        leaseRegistry: world.leaseRegistry,
        providerRuntimeIds: [CLOUD_PROVIDER],
        leaseLifecycleProvider: world.lifecycle,
      }),
      isRequestCanceledError,
    );
    await assertProviderSessionNotOwned(world, {
      tenantId: 'tenant-a',
      runId: 'run-a',
      providerSessionId: 'late-allocation-session',
    });
    assert.deepEqual(world.providerCalls, []);
  } finally {
    clearRequestCanceled(requestId);
  }
});

test('artifacts refuses a provider session returned after release expiry retention', async () => {
  let now = 1_000;
  const world = createWorld({
    now: () => now,
    defaultLeaseTtlMs: 100,
    minLeaseTtlMs: 1,
    maxLeaseTtlMs: 100,
    providerSessionRetentionMs: 50,
  });
  const lease = await allocateLease(world, 'tenant-a', 'run-a');
  world.lifecycle.release = async (releasedLease) => {
    now = releasedLease.expiresAt + 51;
    return { release: 'confirmed', provider: { providerSessionId: 'late-release-session' } };
  };

  await releaseLease(world, lease);
  await assertProviderSessionNotOwned(world, {
    tenantId: 'tenant-a',
    runId: 'run-a',
    providerSessionId: 'late-release-session',
  });
  assert.deepEqual(world.providerCalls, []);
});

type World = {
  leaseRegistry: LeaseRegistry;
  sessionStore: ReturnType<typeof makeSessionStore>;
  providerCalls: CloudArtifactsQuery[];
  lifecycle: {
    allocate: (
      lease: DeviceLease,
      context?: LeaseLifecycleContext,
    ) => Promise<Record<string, unknown>>;
    release: (lease: DeviceLease) => Promise<ProviderLeaseRelease>;
  };
};

test('an allocated lease commits provider outputs that only its tenant lists', async () => {
  const runtime = createRuntimeStateHandle();
  const outputsDir = path.join(mkdtempForTestSync('lease-producer-outputs-'), 'outputs');
  const world = createWorld();
  let reservedFor: DeviceLease | undefined;
  world.lifecycle.allocate = async (lease, context) => {
    reservedFor = lease;
    const output = context?.outputs?.reserve('network-har', `network-${lease.leaseId}.har`);
    assert.ok(output, 'expected the allocation to be handed the daemon output port');
    fs.writeFileSync(output.sink.destination, '{"log":{"version":"1.2","entries":[]}}');
    await output.commit();
    return { providerSessionId: `session-${lease.tenantId}` };
  };
  try {
    const lease = await runtime.run(
      async () =>
        await allocateLease(world, 'tenant-a', 'run-a', (allocated) =>
          createLeaseProducerOutputs(outputsDir, allocated),
        ),
    );
    assert.equal(reservedFor?.leaseId, lease.leaseId);

    const daemonArtifacts = async (tenantId: string) => {
      const response = await runtime.run(
        async () =>
          await handleLeaseCommands({
            host: createTestHostEnvironment(),
            req: leaseRequest('artifacts', { tenantId, runId: 'run-a', leaseId: lease.leaseId }),
            sessionName: 'artifact-test',
            sessionStore: world.sessionStore,
            leaseRegistry: world.leaseRegistry,
          }),
      );
      assert.equal(response?.ok, true);
      return response?.ok
        ? (response.data?.artifacts as unknown as DaemonArtifactInventoryEntry[])
        : [];
    };
    assert.deepEqual(
      (await daemonArtifacts('tenant-a')).map(({ filename }) => filename),
      [`network-${lease.leaseId}.har`],
    );
    assert.deepEqual(await daemonArtifacts('tenant-b'), []);
  } finally {
    runtime.dispose();
  }
});

function createWorld(
  options: {
    now?: () => number;
    defaultLeaseTtlMs?: number;
    minLeaseTtlMs?: number;
    maxLeaseTtlMs?: number;
    providerSessionRetentionMs?: number;
  } = {},
): World {
  const sessionStore = makeSessionStore('agent-device-lease-artifact-ownership-');
  const providerCalls: CloudArtifactsQuery[] = [];
  return {
    leaseRegistry: new LeaseRegistry(options),
    sessionStore,
    providerCalls,
    lifecycle: {
      allocate: async (lease) => ({ providerSessionId: `session-${lease.tenantId}` }),
      release: async (lease) => ({
        release: 'confirmed',
        provider: { providerSessionId: `session-${lease.tenantId}` },
      }),
    },
  };
}

async function allocateLease(
  world: World,
  tenantId: string,
  runId: string,
  producerOutputs?: (lease: DeviceLease) => ProducerOutputs,
): Promise<DeviceLease> {
  const response = await handleLeaseCommands({
    host: createTestHostEnvironment(),
    req: leaseRequest('lease_allocate', {
      tenantId,
      runId,
      leaseBackend: 'android-instance',
      leaseProvider: CLOUD_PROVIDER,
    }),
    sessionName: 'artifact-test',
    sessionStore: world.sessionStore,
    leaseRegistry: world.leaseRegistry,
    providerRuntimeIds: [CLOUD_PROVIDER],
    leaseLifecycleProvider: world.lifecycle,
    producerOutputs,
  });
  assert.equal(response?.ok, true);
  if (!response?.ok) throw new Error('lease allocation failed');
  return response.data?.lease as DeviceLease;
}

async function releaseLease(world: World, lease: DeviceLease): Promise<void> {
  const response = await handleLeaseCommands({
    host: createTestHostEnvironment(),
    req: leaseRequest('lease_release', {
      tenantId: lease.tenantId,
      runId: lease.runId,
      leaseId: lease.leaseId,
      leaseBackend: lease.backend,
      leaseProvider: lease.leaseProvider,
    }),
    sessionName: 'artifact-test',
    sessionStore: world.sessionStore,
    leaseRegistry: world.leaseRegistry,
    providerRuntimeIds: [CLOUD_PROVIDER],
    leaseLifecycleProvider: world.lifecycle,
  });
  assert.equal(response?.ok, true);
}

async function listArtifacts(
  world: World,
  scope: {
    tenantId: string;
    runId: string;
    providerSessionId?: string;
    leaseProvider?: string;
    leaseId?: string;
    leaseBackend?: string;
    flags?: Record<string, string>;
  },
): Promise<DaemonResponse> {
  return (await handleLeaseCommands({
    host: createTestHostEnvironment(),
    req: leaseRequest(
      'artifacts',
      {
        tenantId: scope.tenantId,
        runId: scope.runId,
        leaseProvider: scope.leaseProvider ?? CLOUD_PROVIDER,
        ...(scope.leaseId ? { leaseId: scope.leaseId } : {}),
        ...(scope.leaseBackend ? { leaseBackend: scope.leaseBackend as never } : {}),
      },
      {
        ...scope.flags,
        ...(scope.providerSessionId ? { providerSessionId: scope.providerSessionId } : {}),
      },
    ),
    sessionName: 'artifact-test',
    sessionStore: world.sessionStore,
    leaseRegistry: world.leaseRegistry,
    cloudArtifactProvider: {
      listCloudArtifacts: async (query) => {
        world.providerCalls.push({ ...query });
        return {
          provider: CLOUD_PROVIDER,
          status: 'ready',
          providerSessionId: query.providerSessionId,
          cloudArtifacts: [],
        };
      },
    },
  })) as DaemonResponse;
}

async function assertProviderSessionNotOwned(
  world: World,
  scope: {
    tenantId: string;
    runId: string;
    providerSessionId: string;
    leaseProvider?: string;
  },
): Promise<void> {
  await assert.rejects(
    () => listArtifacts(world, scope),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'UNAUTHORIZED');
      assert.equal(error.details?.reason, 'PROVIDER_SESSION_NOT_OWNED');
      return true;
    },
  );
}

function leaseRequest(
  command: string,
  meta: NonNullable<DaemonRequest['meta']>,
  flags: Record<string, unknown> = {},
): DaemonRequest {
  return {
    command,
    token: 'test-token',
    session: 'artifact-test',
    meta,
    flags,
    positionals: [],
  };
}
