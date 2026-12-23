import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { teardownDaemonSessionForShutdown } from '../http/server-shutdown.ts';
import { recoverAppLogResourcesAfterDaemonLock } from '@agent-device/capture-kit/app-log-resource-recovery';
import { platformResourceCleanupFixture } from '../../__tests__/support/platform-resource-cleanup-fixture.ts';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { createTestAppLogLiveHandle, mkdtempForTestSync } from '@agent-device/test-kit';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { flushDaemonStartupDiagnostics } from '../http/daemon-startup-diagnostics.ts';
import type { SessionState } from '../../core/session-state.ts';
import { unavailableDeviceRuntimeGateway } from '../../__tests__/support/unavailable-device-runtime-gateway.ts';

test('daemon startup awaits app-log recovery after acquiring the lock and before opening servers', () => {
  const source = fs.readFileSync(new URL('../http/daemon-runtime.ts', import.meta.url), 'utf8');
  const acquiredLock = source.indexOf(
    'const registration = attachmentRegistration ?? (await acquireRegistration());',
  );
  const startupRecovery = source.indexOf('await recoverAppLogSessionsAtStartup(');
  const openedServers = source.indexOf('await openDaemonServers(');

  expect(acquiredLock).toBeGreaterThanOrEqual(0);
  expect(startupRecovery).toBeGreaterThan(acquiredLock);
  expect(openedServers).toBeGreaterThan(startupRecovery);

  const recoverySource = fs.readFileSync(
    new URL('../http/daemon-startup-app-log-recovery.ts', import.meta.url),
    'utf8',
  );
  const legacyRecovery = recoverySource.indexOf(
    'await input.ownerLifecycle.recoverLegacyAppLogMarkers(',
  );
  const recovery = recoverySource.indexOf('await recoverAppLogResourcesAfterDaemonLock(');
  expect(legacyRecovery).toBeGreaterThanOrEqual(0);
  expect(recovery).toBeGreaterThan(legacyRecovery);
});

test('daemon startup configures the Apple runner owner after acquiring the lock, not before', () => {
  // #2333/#2415 review: the daemon-owned lease-owner state dir and claim-authority probe must
  // publish only once this process actually holds the daemon lock, so a losing process never
  // configures a global platform owner it does not own.
  const source = fs.readFileSync(new URL('../http/daemon-runtime.ts', import.meta.url), 'utf8');
  const registration = fs.readFileSync(
    new URL('../http/daemon-startup-registration.ts', import.meta.url),
    'utf8',
  );
  const acquiredLock = source.indexOf(
    'const registration = attachmentRegistration ?? (await acquireRegistration());',
  );
  const runnerOwnerConfigured = source.indexOf('await deps.ownerLifecycle.configureForDaemonLock(');
  const lockFailureExit = registration.indexOf(
    "if (acquisition.status !== 'acquired') throw registrationRefused(acquisition.status, paths);",
  );

  expect(lockFailureExit).toBeGreaterThanOrEqual(0);
  expect(registration.indexOf('return registration;')).toBeGreaterThan(lockFailureExit);
  expect(acquiredLock).toBeGreaterThanOrEqual(0);
  expect(runnerOwnerConfigured).toBeGreaterThan(acquiredLock);
});

test('retained startup recovery evidence is flushed after daemon.log publication', async () => {
  const root = mkdtempForTestSync('daemon-runtime-app-log-recovery-diagnostics-');
  const sessionsDir = path.join(root, 'sessions');
  const resourcePath = path.join(sessionsDir, 'session', 'app-log.resource.json');
  fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
  fs.writeFileSync(resourcePath, '{');
  const diagnostics: ResourceDiagnostic[] = [];

  await recoverAppLogResourcesAfterDaemonLock({
    sessionsDir,
    gateway: unavailableDeviceRuntimeGateway,
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  const logPath = path.join(root, 'daemon.log');
  fs.writeFileSync(logPath, 'pre-publication bytes are truncated');
  fs.writeFileSync(logPath, '');
  await flushDaemonStartupDiagnostics(logPath, diagnostics);

  const events = fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { phase: string; data?: Record<string, unknown> });
  expect(events).toEqual([
    expect.objectContaining({
      phase: 'app_log_recovery_record_unreattachable',
      data: expect.objectContaining({ resourcePath }),
    }),
  ]);
});

test('daemon shutdown settles fenced app-log cleanup before finalization can release ownership', async () => {
  const sessionStore = makeSessionStore('daemon-runtime-app-log-shutdown-');
  const session: SessionState = {
    name: 'session',
    device: { platform: 'web', id: 'browser', name: 'Browser', kind: 'device' },
    createdAt: Date.now(),
    actions: [],
  };
  const fence = { token: 'fence', generation: 1 };
  const envelope = createDurableResourceEnvelope({
    resourceKind: 'app-log',
    sessionId: session.name,
    device: { id: session.device.id, family: 'web', kind: 'device' },
    owner: localRuntimeOwner('web'),
    fence,
    lifecycle: 'open',
    descriptor: { version: 1, body: {} },
  });
  let releaseCleanup!: () => void;
  let markCleanupStarted!: () => void;
  const cleanupReleased = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  const cleanupStarted = new Promise<void>((resolve) => {
    markCleanupStarted = resolve;
  });
  const forceCleanup = vi.fn(async () => {
    markCleanupStarted();
    await cleanupReleased;
    return { status: 'cleaned' as const };
  });
  const handle = createTestAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'active', startedAt: 1 }),
    finish: async () => ({ status: 'cleanup-pending', reason: 'cleanup-unconfirmed' }),
    forceCleanup,
  });
  session.appLog = { handle, envelope };
  sessionStore.publish(session.name, session);
  const resourcePath = appLogResourceStore.resolvePath(
    sessionStore.resolveSessionDir(session.name),
  );
  fs.mkdirSync(sessionStore.resolveSessionDir(session.name), { recursive: true });
  fs.writeFileSync(resourcePath, `${JSON.stringify(envelope)}\n`);

  const teardown = teardownDaemonSessionForShutdown({
    ref: sessionStore.lookup(session.name)!,
    sessionStore,
    stderr: { write: () => {} },

    platformCleanup: platformResourceCleanupFixture(),
  });
  await cleanupStarted;

  expect(sessionStore.get(session.name)).toBeDefined();
  releaseCleanup();
  await teardown;

  expect(forceCleanup).toHaveBeenCalledOnce();
  expect(sessionStore.get(session.name)).toBeUndefined();
  expect(appLogResourceStore.read(resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed' },
  });
});
