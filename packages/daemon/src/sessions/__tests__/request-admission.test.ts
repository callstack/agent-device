import { test } from 'vitest';
import assert from 'node:assert/strict';
import { makeIosSession, makeMacOsSession } from '../../__tests__/support/session-factories.ts';
import { parseDaemonPolicy } from '@agent-device/daemon-contracts/daemon-policy-file';
import { AppError } from '@agent-device/kernel/errors';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  assertProviderLeaseRequestNamesSession,
  assertRequestLeaseAdmission,
  isConfinedToAppLease,
} from '../request-admission.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import type { ProviderAppCatalog } from '@agent-device/contracts/device';

// The message names the missing field; the remediation pointer lives in the
// AppError hint, which normalizeError keeps for callers.
function missingLeaseIdError(error: unknown): boolean {
  assert.ok(error instanceof AppError);
  assert.equal(error.message, 'tenant isolation requires lease id.');
  assert.equal(error.details?.hint, 'Allocate a lease with leases.allocate and pass its leaseId.');
  return true;
}

function unallocatedProviderError(leaseProvider: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'DEVICE_NOT_FOUND');
    assert.equal(error.details?.reason, 'provider_instance_unallocated');
    assert.equal(error.details?.leaseProvider, leaseProvider);
    return true;
  };
}

const limrunAppCatalog: ProviderAppCatalog = {
  supports: (provider) => provider === 'limrun',
  list: async () => [],
};

function makeRequest(overrides: Partial<DaemonRequest> = {}): DaemonRequest {
  return {
    token: 'token',
    session: 'default',
    command: 'close',
    positionals: [],
    flags: {},
    ...overrides,
  };
}

// #2016: a tenant-isolated connection (e.g. BrowserStack) whose lease was
// never allocated (`open` was never called) must not surface the generic
// tenant/run/lease admission error when `close` tries to clean it up.
test('close on a tenant-isolated session with no lease ever allocated admits without throwing', () => {
  const registry = new LeaseRegistry();

  const result = assertRequestLeaseAdmission(
    makeRequest({
      command: 'close',
      meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
    }),
    registry,
    undefined,
    { env: process.env },
  );

  assert.equal(result, undefined);
});

test('close on a lease-less but stored tenant-isolated session still requires a lease id', () => {
  // #2016 follow-up: a *stored* session under tenant isolation is keyed by
  // tenant, not by run, so a lease-less stored session could belong to
  // another run in the same tenant. The bypass must not treat "this session
  // record has no lease field" as proof there's nothing to protect — only
  // "no session record exists at all" (the actual deferred-connect case)
  // qualifies.
  const registry = new LeaseRegistry();
  const session = makeIosSession('default');

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'close',
          meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
        }),
        registry,
        session,
        { env: process.env },
      ),
    missingLeaseIdError,
  );
});

test('close with an app target still requires a lease id even with no lease anywhere', () => {
  // #2016 follow-up: `close <app>` with no session resolves its device
  // straight from flags (`closeWithoutSession`), so it must not bypass
  // tenant/lease admission the way a plain `close` (nothing to close) does —
  // otherwise any caller could close an arbitrary flag-selected device on a
  // tenant-isolated fleet without ever presenting a lease.
  const registry = new LeaseRegistry();

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'close',
          positionals: ['com.example.app'],
          meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
        }),
        registry,
        undefined,
        { env: process.env },
      ),
    missingLeaseIdError,
  );
});

test('close with an explicit lease id but no session lease still requires an active lease', () => {
  const registry = new LeaseRegistry();

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'close',
          meta: {
            tenantId: 'tenant-a',
            runId: 'run-1',
            leaseId: 'a'.repeat(32),
            sessionIsolation: 'tenant',
          },
        }),
        registry,
        undefined,
        { env: process.env },
      ),
    /Lease is not active/,
  );
});

test('record stop with no session runs without a lease only when the lease it names ended', () => {
  const registry = new LeaseRegistry();
  const scope = { tenantId: 'tenant-a', runId: 'run-1', leaseBackend: 'ios-instance' } as const;
  const live = registry.allocateLease(scope);
  const admit = (positionals: string[], leaseId: string) =>
    assertRequestLeaseAdmission(
      makeRequest({
        command: 'record',
        positionals,
        meta: { ...scope, leaseId, sessionIsolation: 'tenant' },
      }),
      registry,
      undefined,
      { env: process.env },
    );

  // The handler checks the ended lease id against the owner of the export.
  assert.equal(admit(['stop'], 'a'.repeat(32)), undefined);
  assert.equal(admit(['stop'], live.leaseId)?.leaseId, live.leaseId);
  assert.throws(() => admit(['start'], 'a'.repeat(32)), /Lease is not active/);
});

test('non-close commands on a tenant-isolated session still require a lease id', () => {
  const registry = new LeaseRegistry();

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'snapshot',
          meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
        }),
        registry,
        undefined,
        { env: process.env },
      ),
    missingLeaseIdError,
  );
});

// Runtime providers have no instance without a lease; logical leases keep the missing-lease refusal.
test.each([
  ['bogus', 'unallocated'],
  ['browserstack', 'unallocated'],
  ['proxy', 'missing-lease'],
  ['cloud', 'missing-lease'],
  [' proxy ', 'missing-lease'],
] as const)(
  'sessionless apps for non-catalog provider %j without a lease is refused as %s',
  (leaseProvider, refusal) => {
    const registry = new LeaseRegistry();

    assert.throws(
      () =>
        assertRequestLeaseAdmission(
          makeRequest({
            command: 'apps',
            flags: { platform: 'ios', leaseProvider },
            meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
          }),
          registry,
          undefined,
          { env: process.env },
        ),
      refusal === 'unallocated' ? unallocatedProviderError(leaseProvider) : missingLeaseIdError,
    );
  },
);

test('a padded runtime provider with a blank lease id is refused under its normalized name', () => {
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'shutdown',
          flags: { platform: 'ios', leaseProvider: ' limrun ' },
          meta: { tenantId: 'limrun', runId: 'run-1', sessionIsolation: 'tenant', leaseId: '  ' },
        }),
        new LeaseRegistry(),
        undefined,
        { env: process.env },
      ),
    unallocatedProviderError('limrun'),
  );
});

// #4303: after `close --shutdown` released the instance, `shutdown` on the same connection has no
// lease. It must name the missing instance, not the tenant's missing lease id.
test('shutdown on a tenant provider connection without an instance is refused as unallocated', () => {
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'shutdown',
          flags: { platform: 'ios', leaseProvider: 'limrun' },
          meta: { tenantId: 'limrun', runId: 'run-1', sessionIsolation: 'tenant' },
        }),
        new LeaseRegistry(),
        undefined,
        { env: process.env },
      ),
    unallocatedProviderError('limrun'),
  );
});

test('a lease-less provider request missing its run id still names the run id', () => {
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'shutdown',
          flags: { platform: 'ios', leaseProvider: 'limrun' },
          meta: { tenantId: 'limrun', sessionIsolation: 'tenant' },
        }),
        new LeaseRegistry(),
        undefined,
        { env: process.env },
      ),
    { code: 'INVALID_ARGS', message: 'tenant isolation requires run id.' },
  );
});

test('a provider request with a malformed lease id is still refused as malformed', () => {
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'shutdown',
          flags: { platform: 'ios', leaseProvider: 'limrun' },
          meta: { tenantId: 'limrun', runId: 'run-1', sessionIsolation: 'tenant', leaseId: 'x' },
        }),
        new LeaseRegistry(),
        undefined,
        { env: process.env },
      ),
    missingLeaseIdError,
  );
});

test('sessionless apps admits a provider declared by the runtime app catalog', () => {
  const registry = new LeaseRegistry();

  const result = assertRequestLeaseAdmission(
    makeRequest({
      command: 'apps',
      flags: { platform: 'ios', leaseProvider: 'limrun' },
      meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
    }),
    registry,
    undefined,
    { env: process.env, providerAppCatalog: limrunAppCatalog },
  );

  assert.equal(result, undefined);
});

// #2946 (the other half): a proxy client that allocated a lease with a window longer than the old
// synthetic admission default used to lose that window on the next admitted command — admission
// re-renewed every proxy lease at its own default instead of the window the lease carries. Admission
// now renews for the lease's window (packages/daemon/docs/remote-device-lease-contracts.md); only a request that names a window changes it.
test('admitting a command does not shorten a proxy lease allocated above the old admission default', () => {
  let now = 1_000;
  const registry = new LeaseRegistry({ now: () => now });
  const lease = registry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    deviceKey: 'ios:mobile:SIM-001',
    clientId: 'client-a',
    ttlMs: 600_000,
  });
  now = 2_000;

  const result = assertRequestLeaseAdmission(
    makeRequest({
      command: 'snapshot',
      meta: {
        tenantId: 'tenant-a',
        runId: 'run-1',
        sessionIsolation: 'tenant',
        leaseId: lease.leaseId,
        leaseProvider: 'proxy',
        deviceKey: 'ios:mobile:SIM-001',
        clientId: 'client-a',
      },
    }),
    registry,
    undefined,
    { env: process.env },
  );

  assert.equal(result?.leaseId, lease.leaseId);
  // Without this, a lease handed back untouched would pass: allocation already leaves a 600_000
  // difference between these two stamps, so the delta alone cannot prove admission renewed anything.
  assert.equal(result!.heartbeatAt, 2_000, 'admission renewed at admission time');
  assert.equal(
    result!.expiresAt - result!.heartbeatAt,
    600_000,
    'the window the lease carries, not a smaller default',
  );
});

test('a command that names its own window renews the lease onto it', () => {
  let now = 1_000;
  const registry = new LeaseRegistry({ now: () => now });
  const lease = registry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    deviceKey: 'ios:mobile:SIM-001',
    clientId: 'client-a',
    ttlMs: 600_000,
  });
  now = 2_000;

  const result = assertRequestLeaseAdmission(
    makeRequest({
      command: 'snapshot',
      meta: {
        tenantId: 'tenant-a',
        runId: 'run-1',
        sessionIsolation: 'tenant',
        leaseId: lease.leaseId,
        leaseProvider: 'proxy',
        deviceKey: 'ios:mobile:SIM-001',
        clientId: 'client-a',
        leaseTtlMs: 90_000,
      },
    }),
    registry,
    undefined,
    { env: process.env },
  );

  assert.equal(result!.expiresAt - result!.heartbeatAt, 90_000);
});

test('close still admits and heartbeats a real active lease', () => {
  let now = 1_000;
  const registry = new LeaseRegistry({ now: () => now });
  const lease = registry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
    },
  });
  now = 2_000;

  const result = assertRequestLeaseAdmission(
    makeRequest({
      command: 'close',
      meta: {
        tenantId: 'tenant-a',
        runId: 'run-1',
        sessionIsolation: 'tenant',
        leaseId: lease.leaseId,
      },
    }),
    registry,
    session,
    { env: process.env },
  );

  assert.equal(result?.leaseId, lease.leaseId);
  assert.equal(result?.heartbeatAt, 2_000);
});

function iosLeasedSession(registry: LeaseRegistry) {
  const lease = registry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
    },
  });
  return { lease, session };
}

test.each([
  ['clientId', { meta: { clientId: 'client-b' } }],
  ['deviceKey', { meta: { deviceKey: 'ios:SIM-002' } }],
  ['leaseProvider', { meta: { leaseProvider: 'proxy' } }],
  ['leaseBackend', { flags: { leaseBackend: 'android-instance' } }],
] as const)(
  'a request with the lease id and a %s the session lease does not match is refused',
  (field, extra) => {
    const registry = new LeaseRegistry();
    const { lease, session } = iosLeasedSession(registry);

    assert.throws(
      () =>
        assertRequestLeaseAdmission(
          makeRequest({
            command: 'snapshot',
            flags: { ...('flags' in extra ? extra.flags : {}) },
            meta: { leaseId: lease.leaseId, ...('meta' in extra ? extra.meta : {}) },
          }),
          registry,
          session,
          { env: process.env },
        ),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
        error.details?.field === field,
    );
  },
);

test.each([
  ['clientId', { clientId: '' }],
  ['deviceKey', { deviceKey: '' }],
  ['leaseProvider', { leaseProvider: '' }],
  ['leaseBackend', { leaseBackend: '' as never }],
] as const)('an empty %s differs from the session lease', (field, label) => {
  const registry = new LeaseRegistry();
  const lease = registry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    clientId: 'client-a',
    deviceKey: 'ios:SIM-001',
  });
  const session = makeIosSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: lease.backend,
      leaseProvider: 'proxy',
      clientId: 'client-a',
      deviceKey: 'ios:SIM-001',
    },
  });

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({ command: 'snapshot', meta: { leaseId: lease.leaseId, ...label } }),
        registry,
        session,
        { env: process.env },
      ),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
      error.details?.field === field,
  );
});

test('a lease backend that differs only in case and space matches the session lease', () => {
  const registry = new LeaseRegistry();
  const { lease, session } = iosLeasedSession(registry);

  const admitted = assertRequestLeaseAdmission(
    makeRequest({
      command: 'snapshot',
      meta: { leaseId: lease.leaseId, leaseBackend: ' IOS-SIMULATOR ' as never },
    }),
    registry,
    session,
    { env: process.env },
  );

  assert.equal(admitted?.leaseId, lease.leaseId);
});

test('a request with the session lease id and another lease backend is refused', () => {
  const registry = new LeaseRegistry();
  const lease = hostMacOsAppLease(registry);
  const session = makeMacOsSession('default', {
    lease: {
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
      backend: 'macos-app',
      clientId: lease.clientId,
    },
  });

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'apps',
          meta: { leaseId: lease.leaseId, leaseBackend: 'ios-simulator' },
        }),
        registry,
        session,
        { env: process.env },
      ),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
      error.details?.field === 'leaseBackend',
  );
});

test.each(['close', 'snapshot', 'apps', 'artifacts'])(
  '%s on a leased session without its lease id is refused and renews nothing',
  (command) => {
    let now = 1_000;
    const registry = new LeaseRegistry({ now: () => now });
    const lease = registry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
    const session = makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
      },
    });
    now = 2_000;

    assert.throws(
      () =>
        assertRequestLeaseAdmission(
          makeRequest({
            command,
            meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
          }),
          registry,
          session,
          { env: process.env },
        ),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'UNAUTHORIZED' &&
        error.details?.reason === 'LEASE_SESSION_MISMATCH' &&
        error.details?.field === 'leaseId',
    );
    assert.equal(registry.getLease({ leaseId: lease.leaseId })?.heartbeatAt, 1_000);
  },
);

function hostMacOsAppLease(registry: LeaseRegistry) {
  return registry.putHostLease('a1b2c3d4e5f60718293a4b5c6d7e8f90', {
    tenantId: 'stim',
    runId: 'session-1',
    clientId: 'client-1',
    leaseBackend: 'macos-app',
    leaseProvider: 'proxy',
    deviceKey: 'com.example.app',
    retainOnClose: true,
  });
}

function leaseMeta(lease: { leaseId: string }) {
  return {
    tenantId: 'stim',
    runId: 'session-1',
    leaseId: lease.leaseId,
    leaseBackend: 'macos-app' as const,
    clientId: 'client-1',
    leaseProvider: 'proxy',
    deviceKey: 'com.example.app',
  };
}

test('a request under a macos-app lease is confined to the leased app', () => {
  const registry = new LeaseRegistry();
  const lease = hostMacOsAppLease(registry);
  const session = makeMacOsSession('default', { appBundleId: 'com.example.app' });
  assert.equal(
    assertRequestLeaseAdmission(
      makeRequest({ command: 'snapshot', meta: leaseMeta(lease) }),
      registry,
      session,
      { env: process.env },
    )?.leaseId,
    lease.leaseId,
  );
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({ command: 'snapshot', flags: { surface: 'desktop' }, meta: leaseMeta(lease) }),
        registry,
        session,
        { env: process.env },
      ),
    { code: 'UNAUTHORIZED' },
  );
});

test('a request under a macos-app lease that names no existing session is refused', () => {
  const registry = new LeaseRegistry();
  const lease = hostMacOsAppLease(registry);
  for (const command of ['snapshot', 'screenshot', 'wait', 'find', 'get', 'is']) {
    assert.throws(
      () =>
        assertRequestLeaseAdmission(
          makeRequest({ command, flags: { platform: 'macos' }, meta: leaseMeta(lease) }),
          registry,
          undefined,
          { env: process.env },
        ),
      (error: { code?: string; details?: Record<string, unknown> }) =>
        error.code === 'UNAUTHORIZED' &&
        error.details?.reason === 'MACOS_APP_LEASE_DENIED' &&
        error.details.rule === 'session',
    );
  }
});

test('an expired macos-app lease does not confine standalone inventory', () => {
  let now = 0;
  const registry = new LeaseRegistry({ now: () => now, defaultLeaseTtlMs: 5_000 });
  const lease = registry.allocateLease({
    tenantId: 'stim',
    runId: 'session-1',
    leaseBackend: 'macos-app',
    deviceKey: 'com.example.app',
    ttlMs: 5_000,
  });
  now = 5_000;
  const request = makeRequest({
    command: 'devices',
    meta: { tenantId: 'stim', runId: 'session-1', leaseId: lease.leaseId },
  });
  assert.equal(
    assertRequestLeaseAdmission(request, registry, undefined, { env: process.env }),
    undefined,
  );
});

test('read-only app lease confinement does not sweep an unrelated expired lease', () => {
  let now = 0;
  const expired: string[] = [];
  const registry = new LeaseRegistry({
    now: () => now,
    defaultLeaseTtlMs: 5_000,
    onLeaseExpired: (lease) => expired.push(lease.leaseId),
  });
  const other = registry.allocateLease({ tenantId: 'other', runId: 'old' });
  now = 4_000;
  const active = registry.allocateLease({
    tenantId: 'stim',
    runId: 'current',
    leaseBackend: 'macos-app',
    deviceKey: 'com.example.app',
  });
  now = 5_000;
  assert.equal(
    isConfinedToAppLease(
      makeRequest({ command: 'devices', meta: { leaseId: active.leaseId } }),
      registry,
      undefined,
      undefined,
    ),
    true,
  );
  assert.deepEqual(expired, []);
  assert.equal(registry.consumeExpiredLease(other.leaseId)?.leaseId, other.leaseId);
});

test('a daemon policy that requires a macos-app lease refuses unleased and other-backend requests', () => {
  const policy = parseDaemonPolicy(
    { version: 1, leases: { require: 'macos-app' } },
    '/policy.json',
  );
  const registry = new LeaseRegistry();
  const denied = (error: { details?: Record<string, unknown> }) =>
    error.details?.reason === 'DAEMON_POLICY_DENIED' && error.details.rule === 'lease';
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({ command: 'open', positionals: ['com.apple.finder'] }),
        registry,
        undefined,
        { env: process.env, daemonPolicy: policy },
      ),
    denied,
  );
  const other = registry.allocateLease({
    tenantId: 'stim',
    runId: 'run-2',
    leaseBackend: 'ios-instance',
  });
  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'snapshot',
          meta: {
            tenantId: 'stim',
            runId: 'run-2',
            leaseId: other.leaseId,
            leaseBackend: 'ios-instance',
          },
        }),
        registry,
        undefined,
        { env: process.env, daemonPolicy: policy },
      ),
    denied,
  );
  const lease = hostMacOsAppLease(registry);
  assert.equal(
    assertRequestLeaseAdmission(
      makeRequest({ command: 'snapshot', meta: leaseMeta(lease) }),
      registry,
      makeMacOsSession('default', { appBundleId: 'com.example.app' }),
      { env: process.env, daemonPolicy: policy },
    )?.leaseId,
    lease.leaseId,
  );
});

// A client whose stored lease was replaced must hear that it is inactive, so it reallocates.
test.each([
  ['an ended lease', false, 'LEASE_NOT_FOUND'],
  ['a live lease', true, 'LEASE_SESSION_MISMATCH'],
])('a request naming %s other than its session lease is refused as such', (_name, live, reason) => {
  const registry = new LeaseRegistry();
  const owner = { tenantId: 'tenant-a', runId: 'run-1' };
  const held = registry.allocateLease(owner);
  const other = live ? registry.allocateLease({ tenantId: 'tenant-a', runId: 'run-2' }) : undefined;
  const session = makeIosSession('default', {
    lease: { ...owner, leaseId: held.leaseId, backend: held.backend },
  });

  assert.throws(
    () =>
      assertRequestLeaseAdmission(
        makeRequest({
          command: 'snapshot',
          meta: { ...owner, leaseId: other?.leaseId ?? 'f'.repeat(32), sessionIsolation: 'tenant' },
        }),
        registry,
        session,
        { env: process.env },
      ),
    (error: unknown) => error instanceof AppError && error.details?.reason === reason,
  );
});

const SESSION_LEASE = {
  tenantId: 'tenant-a',
  runId: 'run-1',
  leaseId: 'a'.repeat(32),
  backend: 'ios-simulator',
} as const;

test('an unnamed request reaching a provider lease through its session is refused', () => {
  const session = makeIosSession('default', {
    lease: { ...SESSION_LEASE, leaseProvider: 'proxy' },
  });

  assert.throws(
    () =>
      assertProviderLeaseRequestNamesSession(
        makeRequest({ command: 'snapshot', internal: { sessionOmitted: true } }),
        session,
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'INVALID_ARGS');
      assert.equal(error.details?.reason, 'REMOTE_SESSION_REQUIRED');
      assert.equal(error.details?.leaseProvider, 'proxy');
      return true;
    },
  );
});

test('a named request on the same provider-leased session is not refused', () => {
  const session = makeIosSession('default', {
    lease: { ...SESSION_LEASE, leaseProvider: 'proxy' },
  });

  assertProviderLeaseRequestNamesSession(makeRequest({ command: 'snapshot' }), session);
});

test('an unnamed request on a session whose lease has no provider is not refused', () => {
  const session = makeIosSession('default', { lease: SESSION_LEASE });

  assertProviderLeaseRequestNamesSession(
    makeRequest({ command: 'snapshot', internal: { sessionOmitted: true } }),
    session,
  );
});
