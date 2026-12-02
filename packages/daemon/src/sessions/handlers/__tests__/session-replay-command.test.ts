import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { LeaseRegistry } from '../../../resources/lease-registry.ts';
import {
  unavailableBindDevice,
  unavailableBindExactDevice,
} from '../../../__tests__/support/unavailable-device-runtime-gateway.ts';
import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import { platformResourceCleanupFixture } from '../../../__tests__/support/platform-resource-cleanup-fixture.ts';
import type { SessionCommandParams } from '../session-command-input.ts';
import { handleReplayTestCommand } from '../session-replay-command.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { makeSessionStore } from '../../../__tests__/support/handlers/session-test-harness.ts';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { withClientReplayScriptSources } from '../../../__tests__/support/replay-script-source-fixture.ts';
import { makeIosSession } from '../../../__tests__/support/session-factories.ts';
import {
  mockBindDeviceRuntime,
  mockInspectDeviceRuntimeFacts,
  withTestSessionLock,
} from '../../../__tests__/support/handlers/session-command-harness.ts';
import type { EndedLeaseLedger } from '../../../core/request-ended-leases.ts';
import { lifecycleOperationsSpy } from '../../../__tests__/support/lifecycle-operations-spy.ts';
import { acquireDeviceClaim } from '@agent-device/daemon-contracts/device-claims';

test('replay test handler threads the complete video owner into the application command', async () => {
  const root = mkdtempForTestSync('agent-device-replay-handler-video-');
  const params: SessionCommandParams = {
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    req: {
      token: 'token',
      session: 'default',
      command: 'test',
      internal: {
        admittedArtifactScope: {
          principal: 'local',
          owner: { tenantId: undefined, leaseVerifier: null },
        },
      },
      positionals: [path.join(root, 'suite.ad')],
      flags: { recordVideo: true },
      meta: { cwd: root, requestId: 'replay-handler-video' },
    },
    sessionName: 'default',
    logPath: path.join(root, 'daemon.log'),
    sessionStore: makeSessionStore(),
    platformServices: daemonPlatformServicesFixture(),
    leaseRegistry: new LeaseRegistry(),
    invoke: async () => ({ ok: true, data: {} }),
    bindDevice: unavailableBindDevice,
    bindExactDevice: unavailableBindExactDevice,
    screenRecordingAdmissionLedger: createScreenRecordingAdmissionLedger(),
    requestScope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
    retainDeviceExecutionLock: async () => {},
    throwIfCanceled: () => {},
    reconcileOrphanedDeviceClaim: async () => ({
      status: 'retained' as const,
      reason: 'handler-test' as const,
    }),
    withSessionExecutionLock: withTestSessionLock,
    platformResourceCleanup: platformResourceCleanupFixture(),
  };

  const response = await handleReplayTestCommand(params);

  if (!response || response.ok) throw new Error('Expected a missing-source error response');
  expect(response.error.code).toBe('INVALID_ARGS');
  expect(response.error.message).not.toContain('Screen-recording runtime is not configured');
});

test.each([false, true])(
  'suite cleanup ends its lease and preserves denied-shutdown policy: %s',
  async (shutdownDenied) => {
    const root = mkdtempForTestSync('agent-device-replay-handler-ended-lease-');
    const host = createTestHostEnvironment({
      env: { ...process.env, AGENT_DEVICE_CLAIMS_DIR: path.join(root, 'claims') },
    });
    const scriptPath = path.join(root, 'opens.ad');
    fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\n');
    const sessionStore = makeSessionStore();
    const leaseRegistry = new LeaseRegistry();
    const lease = leaseRegistry.allocateLease({ tenantId: 'tenant-a', runId: 'run-1' });
    const endedLeases: EndedLeaseLedger = [];
    const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
    const wireReq = await withClientReplayScriptSources({
      token: 'token',
      session: 'default',
      command: 'test',
      internal: {
        admittedArtifactScope: {
          principal: 'local',
          owner: { tenantId: undefined, leaseVerifier: null },
        },
      },
      positionals: [scriptPath],
      flags: {},
      meta: { cwd: root, requestId: 'replay-handler-ended-lease', leaseId: lease.leaseId },
    });
    const params: SessionCommandParams = {
      host,
      createCommandSurface: fakeCreateCommandSurface,
      req: {
        ...wireReq,
        internal: {
          endedLeases,
          admittedArtifactScope: {
            principal: 'declared',
            owner: { tenantId: lease.tenantId, leaseVerifier: null },
          },
        },
      },
      deviceShutdownDenied: shutdownDenied,
      sessionName: 'default',
      logPath: path.join(root, 'daemon.log'),
      sessionStore,
      platformServices: daemonPlatformServicesFixture(),
      leaseRegistry,
      invoke: async (nestedReq) => {
        if (nestedReq.command === 'open' && nestedReq.session) {
          const session = makeIosSession(nestedReq.session, {
            bootedByOpen: true,
            lease: {
              backend: lease.backend,
              leaseId: lease.leaseId,
              tenantId: lease.tenantId,
              runId: lease.runId,
            },
          });
          const claim = await acquireDeviceClaim({
            env: host.env,
            device: session.device,
            session: nestedReq.session,
            workspace: host.cwd,
            stateDir: sessionStore.resolveDaemonStateDir(),
            reconcileOrphanedDeviceClaim: async () => ({ status: 'reconciled' }),
          });
          if (claim.status !== 'acquired') throw new Error('Expected an owned replay device claim');
          session.deviceClaim = claim.ownership;
          sessionStore.publish(nestedReq.session, session);
        }
        return { ok: true, data: {} };
      },
      inspectFacts: mockInspectDeviceRuntimeFacts,
      bindDevice: (device, use) => mockBindDeviceRuntime(device, use, undefined, loader),
      bindExactDevice: unavailableBindExactDevice,
      screenRecordingAdmissionLedger: createScreenRecordingAdmissionLedger(),
      requestScope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      retainDeviceExecutionLock: async () => {},
      throwIfCanceled: () => {},
      reconcileOrphanedDeviceClaim: async () => ({
        status: 'retained' as const,
        reason: 'handler-test' as const,
      }),
      withSessionExecutionLock: withTestSessionLock,
      platformResourceCleanup: platformResourceCleanupFixture(),
    };

    const response = await handleReplayTestCommand(params);

    expect(response).toMatchObject({ ok: true });
    if (response?.ok) {
      const tests = response.data?.tests;
      if (!Array.isArray(tests)) throw new Error('Expected suite test results');
      expect(tests[0]?.warnings).toEqual(shutdownDenied ? [expect.any(String)] : undefined);
    }
    expect(endedLeases).toEqual([{ leaseId: lease.leaseId, outcome: 'released' }]);
    expect(leaseRegistry.listActiveLeases()).toHaveLength(0);
    expect(finalizeApplicationClose).toHaveBeenCalledWith(
      expect.objectContaining({ shutdownTarget: !shutdownDenied }),
    );
  },
);
