import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  CloudArtifactsQuery,
  CloudArtifactsResult,
} from '@agent-device/contracts/observability';
import fs from 'node:fs';
import type {
  DeviceLease,
  LeaseLifecycleContext,
  CommittedOutput,
  OutputReservation,
  ProviderLeaseRelease,
} from '@agent-device/contracts/device';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import { makeAndroidSession } from '../../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { sessionLeaseOf } from '../../../core/lease-context.ts';
import { handleLeaseCommands } from '../lease.ts';
import { LeaseRegistry } from '../../../resources/lease-registry.ts';
import {
  endLeaseOutputs,
  retireDownloadableArtifact,
} from '../../../resources/artifact-tracking.ts';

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

test('artifacts refuses a lease id this daemon holds no proof of before provider dispatch', async () => {
  const world = createWorld();

  await assert.rejects(
    () => listArtifacts(world, { tenantId: 'tenant-a', runId: 'run-a', leaseId: 'a'.repeat(32) }),
    isUnknownLeaseRefusal,
  );
  assert.deepEqual(world.providerCalls, []);
});

test.each([
  ['active', false],
  ['ended', true],
] as const)(
  'artifacts by an %s lease id refuses a request without the tenant of the lease',
  async (_phase, ended) => {
    const world = createWorld();
    const lease = await allocateLease(world, 'tenant-a', 'run-a');
    if (ended) await releaseLease(world, lease);
    const withoutTenant = { runId: 'run-a', leaseId: lease.leaseId };

    await assert.rejects(
      () => listArtifacts(world, withoutTenant),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'UNAUTHORIZED' &&
        error.details?.reason === 'TENANT_OUTPUT_MISMATCH',
    );
    assert.deepEqual(world.providerCalls, []);

    for (const owner of [
      { ...withoutTenant, tenantId: ' tenant-a ' },
      { ...withoutTenant, flags: { tenant: 'tenant-a' } },
    ]) {
      assert.equal((await listArtifacts(world, owner)).ok, true);
    }
    assert.deepEqual(
      world.providerCalls.map(({ leaseId }) => leaseId),
      [lease.leaseId, lease.leaseId],
    );
  },
);

test('artifacts on an open leased session takes the tenant from the session lease', async () => {
  const world = createWorld();
  const lease = await allocateLease(world, 'tenant-a', 'run-a');
  world.sessionStore.publish(
    'artifact-test',
    makeAndroidSession('artifact-test', { lease: sessionLeaseOf(lease) }),
  );

  assert.equal((await listArtifacts(world, { leaseId: lease.leaseId })).ok, true);
  assert.deepEqual(
    world.providerCalls.map(({ leaseId }) => leaseId),
    [lease.leaseId],
  );
});

const MINUTE_MS = 60_000;
const UNKNOWN_LEASE_HINT =
  'Check the lease id. A daemon forgets its ended leases when it restarts, and the oldest of them past 10,000: find their files on the provider dashboard.';

test.each([6, 20])(
  'artifacts by a lease id asks the provider %i minutes after the release, for its owner only',
  async (minutes) => {
    let now = 1_000;
    const world = createWorld({ now: () => now });
    const lease = await allocateLease(world, 'tenant-a', 'run-a');
    const owner = { tenantId: 'tenant-a', runId: 'run-a', leaseId: lease.leaseId };
    await releaseLease(world, lease);
    now += minutes * MINUTE_MS;

    await assert.rejects(
      () => listArtifacts(world, { ...owner, tenantId: 'tenant-b' }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'UNAUTHORIZED' &&
        error.details?.field === 'tenantId',
    );
    assert.deepEqual(world.providerCalls, []);

    assert.equal((await listArtifacts(world, owner)).ok, true);
    assert.deepEqual(
      world.providerCalls.map(({ leaseId }) => leaseId),
      [lease.leaseId],
    );
  },
);

test('a lease keeps its provider outputs to its holder, and its release delivers the last one', async () => {
  const runtime = createRuntimeStateHandle();
  const world = createWorld({ onLeaseEnding: endLeaseOutputs });
  const held: { output?: OutputReservation; delivered?: CommittedOutput } = {};
  world.lifecycle.allocate = async (_lease, context) => {
    const output = context?.outputs?.reserve('network-har', 'network.har');
    assert.ok(output, 'expected the allocation to be handed the daemon output port');
    fs.writeFileSync(output.sink.destination, 'snapshot');
    await output.commit();
    held.output = output;
    return {};
  };
  world.lifecycle.release = async () => {
    const { output } = held;
    assert.ok(output && !output.live(), 'the lease fences its output before the provider releases');
    fs.writeFileSync(output.sink.destination, 'final');
    held.delivered = await output.deliver();
    return { release: 'confirmed', provider: {} };
  };
  const daemonArtifacts = async (tenantId: string, leaseId: string | undefined) => {
    const response = await handleLeaseCommands({
      host: createTestHostEnvironment(),
      req: leaseRequest('artifacts', { tenantId, runId: 'run-a', leaseId }),
      sessionName: 'artifact-test',
      sessionStore: world.sessionStore,
      leaseRegistry: world.leaseRegistry,
    });
    assert.ok(response?.ok);
    const { artifacts, expired } = response.data as Record<string, { filename?: string }[]>;
    const names = (list: { filename?: string }[] = []) => list.map(({ filename }) => filename);
    return { ready: names(artifacts), expired: names(expired) };
  };
  try {
    await runtime.run(async () => {
      const stateDir = mkdtempForTestSync('lease-producer-outputs-');
      const lease = await allocateLease(world, 'tenant-a', 'run-a', stateDir);
      const nothing = { ready: [], expired: [] };
      assert.deepEqual(await daemonArtifacts('tenant-a', lease.leaseId), {
        ready: ['network.har'],
        expired: [],
      });

      await releaseLease(world, lease);

      assert.deepEqual(await daemonArtifacts('tenant-a', lease.leaseId), {
        ready: ['network.har'],
        expired: ['network.har'],
      });
      assert.deepEqual(await daemonArtifacts('tenant-a', undefined), nothing);
      assert.deepEqual(await daemonArtifacts('tenant-b', lease.leaseId), nothing);

      // A registry without the lease holds no proof of it, and the lease id still proves its own outputs.
      world.leaseRegistry = new LeaseRegistry();
      world.providerCalls.length = 0;
      const owner = { tenantId: 'tenant-a', runId: 'run-a', leaseId: lease.leaseId };
      const availability = async () => {
        const response = await listArtifacts(world, owner);
        assert.ok(response.ok);
        return (response.data as CloudArtifactsResult).cloudArtifacts.map(
          ({ availability: state, metadata }) => [state, metadata?.reason],
        );
      };
      assert.deepEqual(await availability(), [['ready', undefined]]);
      await retireDownloadableArtifact(held.delivered!.artifactId);
      assert.deepEqual(await availability(), [['unavailable', 'har-expired']]);
      await assert.rejects(
        () => listArtifacts(world, { ...owner, tenantId: 'tenant-b' }),
        isUnknownLeaseRefusal,
      );
      assert.deepEqual(world.providerCalls, []);
    });
  } finally {
    runtime.dispose();
  }
});

function isUnknownLeaseRefusal(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === 'UNAUTHORIZED' &&
    error.details?.reason === 'LEASE_NOT_FOUND' &&
    error.details.hint === UNKNOWN_LEASE_HINT
  );
}

function createWorld(
  options: {
    now?: () => number;
    defaultLeaseTtlMs?: number;
    minLeaseTtlMs?: number;
    maxLeaseTtlMs?: number;
    providerSessionRetentionMs?: number;
    onLeaseEnding?: (leaseId: string) => void;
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
  stateDir?: string,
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
    stateDir,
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
    tenantId?: string;
    runId?: string;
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
