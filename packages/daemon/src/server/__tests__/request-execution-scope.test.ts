import { createLeaseSessionEnd } from '../lease-session-end.ts';
import { resolveSessionRequestLogPath } from '@agent-device/daemon-contracts/session-artifact-paths';
import {
  daemonPlatformServicesFixture,
  daemonClaimRecoveryGatewayFixture,
} from '../../__tests__/support/platform-services-fixture.ts';
import { afterAll, test, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  emitDiagnostic,
  flushDiagnosticsToSessionFile,
  getDiagnosticsMeta,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { makeAndroidSession, makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import {
  createRequestExecutionScope,
  getLeaseRegistryExecutionLocks,
  prepareLockedRequestScope,
} from '../request-execution-scope.ts';
import { resolveSessionScope } from '../../sessions/session-routing.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import {
  mkdtempForTestSync,
  createTestHostEnvironment,
  bindTestCommandHost,
} from '@agent-device/test-kit';
import { makeTestScreenRecordingResource } from '../../__tests__/support/screen-recording-live-handle.ts';
import { handleSessionCloseCommands } from '../../sessions/session-lifecycle/internal/session-close.ts';
import {
  platformRequestScopeFixture,
  unavailableDeviceRuntimeGateway,
} from '../../__tests__/support/unavailable-device-runtime-gateway.ts';

bindTestCommandHost();

const TEST_ROOT = mkdtempForTestSync('agent-device-request-execution-scope-');
const LOG_PATH = path.join(TEST_ROOT, 'diagnostics.log');

afterAll(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

test('createRequestExecutionScope applies tenant scoping and locked lease admission', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    clientId: 'client-a',
    deviceKey: 'ios:sim-1',
  });

  const scope = await createTestRequestScope({
    req: makeRequest({
      session: 'default',
      command: 'snapshot',
      meta: {
        tenantId: 'tenant-a',
        runId: 'run-1',
        leaseId: lease.leaseId,
        leaseProvider: 'proxy',
        clientId: 'client-a',
        deviceKey: 'ios:sim-1',
        sessionIsolation: 'tenant',
      },
    }),
    sessionStore,
    leaseRegistry,
  });

  expect(scope.req.session).toBe('tenant-a:default');
  expect(scope.req.meta?.tenantId).toBe('tenant-a');
  expect(scope.sessionName).toBe('tenant-a:default');
  const admittedLeaseId = await scope.runLocked(
    async () => scope.req.internal?.admittedLease?.leaseId,
  );
  expect(admittedLeaseId).toBe(lease.leaseId);
});

test('createRequestExecutionScope is the single defaulting authority for the apps filter', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-defaults-');
  const leaseRegistry = new LeaseRegistry();

  const defaulted = await createTestRequestScope({
    req: makeRequest({ command: 'apps' }),
    sessionStore,
    leaseRegistry,
  });
  expect(defaulted.req.flags?.appsFilter).toBe('user-installed');

  const overridden = await createTestRequestScope({
    req: makeRequest({ command: 'apps', flags: { appsFilter: 'all' } }),
    sessionStore,
    leaseRegistry,
  });
  expect(overridden.req.flags?.appsFilter).toBe('all');

  const untouched = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry,
  });
  expect(untouched.req.flags?.appsFilter).toBeUndefined();
});

test('createRequestExecutionScope resolves session-scoped request and runner log paths', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const cwd = fs.mkdtempSync(path.join(TEST_ROOT, 'cwd-scope-'));
  fs.mkdirSync(path.join(cwd, '.git'));

  const scope = await withDiagnosticsScope(
    { command: 'snapshot', requestId: 'request-logs-1', logPath: LOG_PATH },
    async () => {
      const req = makeRequest({ meta: { cwd, requestId: 'request-logs-1' } });
      const leaseRegistry = new LeaseRegistry();
      const created = await createTestRequestScope({ req, sessionStore, leaseRegistry });
      expect(getDiagnosticsMeta().runnerLogPath).toBe(created.runnerLogPath);
      return created;
    },
  );

  expect(scope.sessionName).toMatch(/^cwd:[a-f0-9]{16}:default$/);
  expect(scope.requestLogPath).toMatch(
    /cwd_[a-f0-9]{16}_default\/request-records\/request-logs-1\.ndjson$/,
  );
  expect(scope.runnerLogPath).toMatch(/cwd_[a-f0-9]{16}_default\/runner\.log$/);
});

test('a relative session name is rejected before any session artifact path is written', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const stateDir = sessionStore.resolveDaemonStateDir();
  const requestId = 'relative-session-1';

  await withDiagnosticsScope({ command: 'snapshot', requestId, logPath: LOG_PATH }, async () => {
    await expect(
      createTestRequestScope({
        req: makeRequest({ session: '..', meta: { requestId } }),
        sessionStore,
        leaseRegistry: new LeaseRegistry(),
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
      message: expect.stringMatching(/session name/i),
    });
    flushDiagnosticsToSessionFile({ force: true });
  });

  // Nothing landed in the state dir itself (where `sessions/..` resolves to).
  expect(fs.readdirSync(stateDir).filter((entry) => entry !== 'sessions')).toEqual([]);
});

test('request diagnostics flush into the effective session request log', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const cwd = fs.mkdtempSync(path.join(TEST_ROOT, 'diag-scope-'));
  fs.mkdirSync(path.join(cwd, '.git'));

  const result = await withDiagnosticsScope(
    { command: 'snapshot', requestId: 'request-diag-1', logPath: LOG_PATH },
    async () => {
      const scope = await createTestRequestScope({
        req: makeRequest({ meta: { cwd, requestId: 'request-diag-1' } }),
        sessionStore,
        leaseRegistry: new LeaseRegistry(),
      });
      return {
        expectedPath: scope.requestLogPath,
        flushedPath: flushDiagnosticsToSessionFile({ force: true })?.path ?? null,
      };
    },
  );

  expect(result.flushedPath).toBe(result.expectedPath);
  expect(fs.readFileSync(result.expectedPath, 'utf8')).toContain('"phase":"request_start"');
});

test('runLocked rejects tenant requests without an active lease', async () => {
  const scope = await createTestRequestScope({
    req: makeRequest({
      session: 'default',
      command: 'snapshot',
      meta: {
        tenantId: 'tenant-a',
        runId: 'run-1',
        leaseId: '0'.repeat(32),
        sessionIsolation: 'tenant',
      },
    }),
    sessionStore: makeSessionStore('agent-device-request-scope-'),
    leaseRegistry: new LeaseRegistry(),
  });

  await expect(scope.runLocked(async () => 'ran')).rejects.toThrow(/Lease is not active/);
});

test('a request that sends only the session lease id is admitted under the stored lease scope', async () => {
  let now = 1_000;
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry({ now: () => now });
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    clientId: 'client-a',
    deviceKey: 'ios:sim-1',
  });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
        leaseProvider: 'proxy',
        clientId: 'client-a',
        deviceKey: 'ios:sim-1',
      },
    }),
  );
  now = 2_000;

  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
  });

  await scope.runLocked(async () => 'ran');

  expect(scope.sessionName).toBe('default');
  const activeLease = leaseRegistry.listActiveLeases()[0];
  expect(activeLease?.heartbeatAt).toBe(2_000);
  expect(activeLease?.expiresAt).toBe(62_000);
});

test('leased session heartbeat is serialized with the request execution lock', async () => {
  let now = 1_000;
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry({ now: () => now });
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'proxy',
    clientId: 'client-a',
    deviceKey: 'ios:sim-1',
  });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
        leaseProvider: 'proxy',
        clientId: 'client-a',
        deviceKey: 'ios:sim-1',
      },
    }),
  );

  const first = await createTestRequestScope({
    req: makeRequest({ command: 'click', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
  });
  const second = await createTestRequestScope({
    req: makeRequest({ command: 'click', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
  });

  let releaseFirst: () => void = () => {};
  let firstEntered: () => void = () => {};
  const firstEnteredPromise = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  now = 2_000;
  const firstRun = first.runLocked(
    async () =>
      await new Promise<void>((release) => {
        releaseFirst = release;
        firstEntered();
      }),
  );
  await firstEnteredPromise;
  expect(leaseRegistry.listActiveLeases()[0]?.heartbeatAt).toBe(2_000);

  now = 3_000;
  const secondRun = second.runLocked(async () => 'second');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(leaseRegistry.listActiveLeases()[0]?.heartbeatAt).toBe(2_000);

  releaseFirst();
  await firstRun;
  await expect(secondRun).resolves.toBe('second');
  expect(leaseRegistry.listActiveLeases()[0]?.heartbeatAt).toBe(3_000);
});

test('a later external command cannot interleave with replay observation finalization', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('default', makeIosSession('default'));
  const leaseRegistry = new LeaseRegistry();
  const replay = await createTestRequestScope({
    req: makeRequest({ command: 'replay' }),
    sessionStore,
    leaseRegistry,
  });
  const laterSnapshot = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry,
  });

  let finishReplay: () => void = () => {};
  let replayEntered: () => void = () => {};
  const replayEnteredPromise = new Promise<void>((resolve) => {
    replayEntered = resolve;
  });
  const replayRun = replay.runLocked(
    async () =>
      await new Promise<void>((resolve) => {
        finishReplay = resolve;
        replayEntered();
      }),
  );
  await replayEnteredPromise;

  let laterCommandEntered = false;
  const laterRun = laterSnapshot.runLocked(async () => {
    laterCommandEntered = true;
  });
  await Promise.resolve();
  expect(laterCommandEntered).toBe(false);

  finishReplay();
  await replayRun;
  await laterRun;
  expect(laterCommandEntered).toBe(true);
});

test('a fresh replay keeps its session lock after a nested open binds the device', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();
  const replay = await createTestRequestScope({
    req: makeRequest({ command: 'replay' }),
    sessionStore,
    leaseRegistry,
  });

  let finishReplay: () => void = () => {};
  let sessionOpened: () => void = () => {};
  const sessionOpenedPromise = new Promise<void>((resolve) => {
    sessionOpened = resolve;
  });
  const replayRun = replay.runLocked(
    async () =>
      await new Promise<void>((resolve) => {
        sessionStore.publish('default', makeIosSession('default'));
        finishReplay = resolve;
        sessionOpened();
      }),
  );
  await sessionOpenedPromise;

  const laterSnapshot = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry,
  });
  let laterCommandEntered = false;
  const laterRun = laterSnapshot.runLocked(async () => {
    laterCommandEntered = true;
  });
  await Promise.resolve();
  expect(laterCommandEntered).toBe(false);

  finishReplay();
  await replayRun;
  await laterRun;
  expect(laterCommandEntered).toBe(true);
});

test('leased session rejects mismatched lease id before dispatch', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
      },
    }),
  );

  // Another live lease: an ended one is refused as inactive instead.
  const other = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-2' });
  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot', meta: { leaseId: other.leaseId } }),
    sessionStore,
    leaseRegistry,
  });

  await expect(scope.runLocked(async () => 'ran')).rejects.toThrow(
    /Lease does not match session owner \(leaseId\)/,
  );
});

test.each([
  ['leaseProvider', { leaseProvider: 'cloud' }],
  ['clientId', { clientId: 'client-b' }],
  ['deviceKey', { deviceKey: 'ios:SIM-002' }],
] as const)('leased session rejects mismatched %s before dispatch', async (_field, meta) => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
        leaseProvider: 'proxy',
        clientId: 'client-a',
        deviceKey: 'ios:SIM-001',
      },
    }),
  );

  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot', meta: { leaseId: lease.leaseId, ...meta } }),
    sessionStore,
    leaseRegistry,
  });

  await expect(scope.runLocked(async () => 'ran')).rejects.toThrow(
    /Lease does not match session owner/,
  );
});

test('local unleased session admission still succeeds', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('default', makeIosSession('default'));

  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });

  expect(scope.sessionName).toBe('default');
});

test('local unleased session ignores stale lease id without tenant scope', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('default', makeIosSession('default'));
  const scope = await createTestRequestScope({
    req: makeRequest({
      command: 'snapshot',
      meta: { leaseId: '1'.repeat(32) },
    }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });

  await expect(scope.runLocked(async () => 'ran')).resolves.toBe('ran');
});

test('provider lease admission succeeds without a device key', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseBackend: 'android-instance',
    leaseProvider: 'limrun',
  });
  sessionStore.publish(
    'default',
    makeAndroidSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
        leaseProvider: 'limrun',
      },
    }),
  );

  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
  });

  expect(scope.sessionName).toBe('default');
});

// A lease renewed only at admission lets one command slower than its inactivity TTL
// expire the lease paying for the device it is using, and expiry then tears the
// provider session down under the client still waiting for that same command. Found
// while investigating #2509, whose cloud session ran on a ten-minute lease and so
// lost its session some other way.
test('an admitted request that outlives the lease TTL keeps its lease and session', async () => {
  let now = 1_000;
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry({
    defaultLeaseTtlMs: 10,
    minLeaseTtlMs: 1,
    now: () => now,
  });
  const lease = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
      },
    }),
  );

  const slow = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
  });
  // The capture is still being waited on when it crosses the TTL, as a cloud
  // page-source read does on a screen that never goes idle.
  expect(await slow.runLocked(async () => (now = 1_011))).toBe(1_011);

  const next = await createTestRequestScope({
    req: makeRequest({ command: 'screenshot', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
  });
  expect(await next.runLocked(async () => 'ran')).toBe('ran');
  expect(sessionStore.get('default')).toBeDefined();
});

test('expired leased session cleanup waits for the request execution lock', async () => {
  let now = 1_000;
  const requestId = 'request-scope-holds-execution-lock';
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry({
    defaultLeaseTtlMs: 10,
    minLeaseTtlMs: 1,
    now: () => now,
    onLeaseExpired: (lease) => {
      void leaseSessionEnd.end(lease.leaseId, 'LEASE_EXPIRED');
    },
  });
  let firstFinished = false;
  const teardown = vi.fn(async () => expect(firstFinished).toBe(true));
  const leaseSessionEnd = createLeaseSessionEnd({
    env: sessionStore.host.env,
    executionLocks: getLeaseRegistryExecutionLocks(leaseRegistry),
    sessionStore,
    teardownSession: teardown,
    cleanupSessionlessExecutionHost: async () => {},
  });
  const lease = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
  sessionStore.publish(
    'default',
    makeIosSession('default', {
      lease: {
        leaseId: lease.leaseId,
        tenantId: lease.tenantId,
        runId: lease.runId,
        backend: lease.backend,
      },
    }),
  );
  const first = await createTestRequestScope({
    req: makeRequest({ command: 'click', meta: { leaseId: lease.leaseId, requestId } }),
    sessionStore,
    leaseRegistry,
  });
  const second = await createTestRequestScope({
    req: makeRequest({ command: 'click', meta: { leaseId: lease.leaseId } }),
    sessionStore,
    leaseRegistry,
    leaseSessionEnd,
  });

  let releaseFirst: () => void = () => {};
  let firstEntered: () => void = () => {};
  const firstEnteredPromise = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  const firstRun = first.runLocked(
    async () =>
      await new Promise<void>((release) => {
        releaseFirst = release;
        firstEntered();
      }),
  );
  await firstEnteredPromise;
  // The client walked away from this request. Abandoned work no longer defers the
  // expiry it is sitting on, which is what makes this case about the lock and not
  // about in-flight lease liveness.
  markRequestCanceled(requestId);

  now = 1_011;
  expect(leaseRegistry.consumeExpiredLeases()).toMatchObject([{ leaseId: lease.leaseId }]);
  const dispatch = vi.fn(async () => 'second');
  const refused = expect(second.runLocked(dispatch)).rejects.toMatchObject({
    details: { reason: 'LEASE_NOT_FOUND' },
  });

  try {
    await Promise.resolve();
    expect(teardown).not.toHaveBeenCalled();
    firstFinished = true;
    releaseFirst();
    await firstRun;
    await refused;
    expect(dispatch).not.toHaveBeenCalled();
    expect(teardown).toHaveBeenCalledOnce();
    expect(sessionStore.get('default')).toBeUndefined();
  } finally {
    releaseFirst();
    clearRequestCanceled(requestId);
  }
});

test('tenant lease rejection flushes diagnostics into the effective session request log', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const requestId = 'tenant-lease-rejection';
  let flushedPath: string | null = null;

  await withDiagnosticsScope({ command: 'snapshot', requestId, logPath: LOG_PATH }, async () => {
    const scope = await createTestRequestScope({
      req: makeRequest({
        session: 'default',
        command: 'snapshot',
        meta: {
          tenantId: 'tenant-a',
          runId: 'run-1',
          leaseId: '0'.repeat(32),
          sessionIsolation: 'tenant',
          requestId,
        },
      }),
      sessionStore,
      leaseRegistry: new LeaseRegistry(),
    });
    await expect(scope.runLocked(async () => 'ran')).rejects.toThrow(/Lease is not active/);
    flushedPath = flushDiagnosticsToSessionFile({ force: true })?.path ?? null;
  });

  const expectedPath = resolveSessionRequestLogPath(
    sessionStore.resolveSessionDir('tenant-a:default'),
    requestId,
    'request-records',
  );
  expect(flushedPath).toBe(expectedPath);
  expect(fs.readFileSync(expectedPath, 'utf8')).toContain('"phase":"request_start"');
});

test('prepareLockedRequestScope preserves existing-session selector validation', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('default', makeAndroidSession('default'));
  const scope = await createTestRequestScope({
    req: makeRequest({
      command: 'snapshot',
      flags: {
        platform: 'ios',
      },
    }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });

  await expect(
    scope.runLocked(() =>
      prepareLockedRequestScope({
        scope,
        sessionStore,
        trackDownloadableArtifact: () => 'artifact-id',
      }),
    ),
  ).rejects.toThrow(/already bound to android device "Pixel" \(emulator-5554\).*--platform=ios/i);
});

test('prepareLockedRequestScope blocks commands for invalidated recordings before handlers run', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const session = makeIosSession('default');
  session.screenRecording = makeTestScreenRecordingResource(session, {
    backend: 'runner AVAssetWriter',
    outPath: '/tmp/recording.mp4',
    startedAt: Date.now(),
    showTouches: true,
    invalidatedReason: 'iOS runner session restarted during recording',
  });
  sessionStore.publish('default', session);
  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });

  const result = await withDiagnosticsScope(
    { command: 'snapshot', logPath: LOG_PATH },
    async () =>
      await scope.runLocked(() =>
        prepareLockedRequestScope({
          scope,
          sessionStore,
          trackDownloadableArtifact: () => 'artifact-id',
        }),
      ),
  );

  expect(result.type).toBe('response');
  if (result.type === 'response') {
    expect(result.response.ok).toBe(false);
    if (!result.response.ok) {
      expect(result.response.error.message).toBe('iOS runner session restarted during recording');
    }
  }
});

test('prepareLockedRequestScope passes the session runner log path into handler context', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('default', makeIosSession('default'));
  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });

  const result = await scope.runLocked(() =>
    prepareLockedRequestScope({
      scope,
      sessionStore,
      trackDownloadableArtifact: () => 'artifact-id',
    }),
  );

  expect(result.type).toBe('scope');
  if (result.type === 'scope') {
    expect(result.scope.logPath).toBe(scope.runnerLogPath);
    expect(result.scope.contextFromFlags(undefined).logPath).toBe(scope.runnerLogPath);
  }
});

test('prepareLockedRequestScope streams ordinary diagnostics into the active trace', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const tracePath = path.join(TEST_ROOT, 'active-session.trace');
  const owner = { tenantId: undefined, leaseVerifier: null };
  const trace = { outPath: tracePath, startedAt: Date.now(), owner };
  sessionStore.publish('default', makeIosSession('default', { trace }));
  const scope = await createTestRequestScope({
    req: makeRequest({ command: 'snapshot' }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });

  await withDiagnosticsScope({ command: 'snapshot', logPath: LOG_PATH }, async () => {
    await scope.runLocked(async () => {
      const result = await prepareLockedRequestScope({
        scope,
        sessionStore,
        trackDownloadableArtifact: () => 'artifact-id',
      });
      expect(result.type).toBe('scope');
      emitDiagnostic({ phase: 'trace_regression_canary' });
    });
  });

  expect(fs.readFileSync(tracePath, 'utf8')).toContain('"phase":"trace_regression_canary"');
});

test('runLocked rejects a canceled request before executing work', async () => {
  const requestId = 'request-scope-canceled-before-lock';
  const scope = await createTestRequestScope({
    req: makeRequest({ meta: { requestId } }),
    sessionStore: makeSessionStore('agent-device-request-scope-'),
    leaseRegistry: new LeaseRegistry(),
  });

  markRequestCanceled(requestId);
  try {
    await expect(scope.runLocked(async () => 'ran')).rejects.toThrow(/request canceled/);
  } finally {
    clearRequestCanceled(requestId);
  }
});

test('runLocked rejects a request canceled while waiting for its execution lock', async () => {
  const requestId = 'request-scope-canceled-after-lock';
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('default', makeIosSession('default'));
  const leaseRegistry = new LeaseRegistry();
  const first = await createTestRequestScope({
    req: makeRequest({ command: 'click' }),
    sessionStore,
    leaseRegistry,
  });
  const second = await createTestRequestScope({
    req: makeRequest({ command: 'click', meta: { requestId } }),
    sessionStore,
    leaseRegistry,
  });
  let releaseLock: () => void = () => {};
  const lockReleased = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const firstRun = first.runLocked(async () => await lockReleased);
  const secondRun = second.runLocked(async () => 'ran');
  const secondExpectation = expect(secondRun).rejects.toThrow(/request canceled/);

  markRequestCanceled(requestId);
  releaseLock();
  try {
    await firstRun;
    await secondExpectation;
  } finally {
    clearRequestCanceled(requestId);
  }
});

// #2016 router-level regression: a deferred remote connection (`connect`
// succeeded, `open` never ran, so the daemon never allocated a lease or
// created a session) reaches `close`'s own SESSION_NOT_FOUND outcome
// through the real tenant-scoping + locked-admission pipeline, rather than
// throwing the generic tenant-isolation error before `handleSessionCloseCommands`
// ever runs. No provider is touched — there is nothing to release.
test('router: deferred tenant connect with no daemon session closes as SESSION_NOT_FOUND without touching the provider', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();
  const release = vi.fn(async () => ({ release: 'confirmed' as const }));

  const scope = await createTestRequestScope({
    req: makeRequest({
      session: 'default',
      command: 'close',
      meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
    }),
    sessionStore,
    leaseRegistry,
  });
  expect(scope.sessionName).toBe('tenant-a:default');

  const response = await scope.runLocked(async () =>
    handleSessionCloseCommands({
      host: createTestHostEnvironment(),
      platformServices: daemonPlatformServicesFixture(),
      req: scope.req,
      sessionName: scope.sessionName,
      logPath: scope.requestLogPath,
      sessionStore,
      leaseRegistry,
      leaseLifecycleProvider: { release },
    }),
  );

  expect(response.ok).toBe(false);
  if (!response.ok) {
    expect(response.error.code).toBe('SESSION_NOT_FOUND');
  }
  expect(release).not.toHaveBeenCalled();
});

// The same deferred connection, but with an app-target `close <app>`. This
// must not reach `handleSessionCloseCommands` at all — an app-target close with no
// session resolves its device straight from flags, so it stays behind full
// lease/tenant admission (the router rejects it before dispatch).
test('router: deferred tenant connect still refuses an app-target close before dispatch', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  const leaseRegistry = new LeaseRegistry();

  const scope = await createTestRequestScope({
    req: makeRequest({
      session: 'default',
      command: 'close',
      positionals: ['com.example.app'],
      meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
    }),
    sessionStore,
    leaseRegistry,
  });

  await expect(scope.runLocked(async () => 'unreachable')).rejects.toThrow(
    /tenant isolation requires lease id/,
  );
});

// A stored session that already exists under this tenant-scoped name but
// happens to carry no lease must still be refused: it could belong to a
// different run in the same tenant (sessions are tenant-scoped, not
// run-scoped), so a missing lease field alone is not proof of ownership.
test('router: an existing lease-less session under tenant isolation still refuses close', async () => {
  const sessionStore = makeSessionStore('agent-device-request-scope-');
  sessionStore.publish('tenant-a:default', makeIosSession('tenant-a:default'));
  const leaseRegistry = new LeaseRegistry();

  const scope = await createTestRequestScope({
    req: makeRequest({
      session: 'default',
      command: 'close',
      meta: { tenantId: 'tenant-a', runId: 'run-1', sessionIsolation: 'tenant' },
    }),
    sessionStore,
    leaseRegistry,
  });
  expect(scope.sessionName).toBe('tenant-a:default');

  await expect(scope.runLocked(async () => 'unreachable')).rejects.toThrow(
    /tenant isolation requires lease id/,
  );
});

function createTestRequestScope(
  params: Omit<
    Parameters<typeof createRequestExecutionScope>[0],
    | 'platformServices'
    | 'claimRecoveryGateway'
    | 'trackClaimRecoveryDisposal'
    | 'deviceRuntimeGateway'
    | 'platformRequestScope'
    | 'host'
  > &
    Partial<Pick<Parameters<typeof createRequestExecutionScope>[0], 'host'>>,
) {
  return createRequestExecutionScope({
    host: createTestHostEnvironment(),
    ...params,
    platformServices: daemonPlatformServicesFixture(),
    claimRecoveryGateway: daemonClaimRecoveryGatewayFixture(),
    trackClaimRecoveryDisposal: () => {},
    deviceRuntimeGateway: unavailableDeviceRuntimeGateway,
    platformRequestScope: platformRequestScopeFixture(),
  });
}

function makeRequest(overrides: Partial<DaemonRequest> = {}): DaemonRequest {
  return {
    token: 'test-token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    ...overrides,
  };
}

// The `attachesToSession` routing option is derived from the command's own registry classification,
// so a swapped derivation has to be visible somewhere: an inventory command must keep resolving an
// address across implicit session ambiguity, and a session command must refuse instead of picking
// one workspace session by open order.
async function createScopeAcrossTwoImplicitWorkspaceSessions(command: string) {
  const root = mkdtempForTestSync('agent-device-request-scope-ambiguity-');
  fs.mkdirSync(path.join(root, '.git'));
  const scope = resolveSessionScope({ ...makeRequest({ command }), meta: { cwd: root } });
  if (scope.kind !== 'cwd') throw new Error('expected a cwd session scope');
  const sessionStore = makeSessionStore('agent-device-request-scope-ambiguity-');
  sessionStore.publish(
    `cwd:${scope.id}:ios`,
    makeIosSession('default', { sessionScope: { kind: 'cwd', id: scope.id } }),
  );
  sessionStore.publish(
    `cwd:${scope.id}:android`,
    makeAndroidSession('default', { sessionScope: { kind: 'cwd', id: scope.id } }),
  );
  return await createTestRequestScope({
    req: makeRequest({ command, meta: { cwd: root, requestId: `ambiguity-${command}` } }),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });
}

test('createRequestExecutionScope lets session list route across implicit session ambiguity', async () => {
  const scope = await createScopeAcrossTwoImplicitWorkspaceSessions('session_list');

  expect(scope.sessionName).toMatch(/^cwd:[a-f0-9]{16}:default$/);
  await scope[Symbol.asyncDispose]();
});

test('createRequestExecutionScope refuses a session command across implicit session ambiguity', async () => {
  await expect(createScopeAcrossTwoImplicitWorkspaceSessions('press')).rejects.toMatchObject({
    code: 'AMBIGUOUS_MATCH',
  });
});
