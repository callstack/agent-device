import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { providerRuntimeOwner, unavailableFact } from '@agent-device/contracts/platform-runtime';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  createTestHostEnvironment,
  createUnavailableRuntimeFactsForTest,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import {
  applicationLifecycleResourceFixture,
  daemonRuntimeDepsFixture,
} from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { makeAndroidSession } from '../../__tests__/support/session-factories.ts';
import { createLifecycleDeviceRuntimeGatewaySpies } from '../../__tests__/support/test-device-runtime-gateway.ts';

const probe = vi.hoisted(() => ({
  store: undefined as import('../../core/session-store.ts').SessionStore | undefined,
  registry: undefined as import('../../resources/lease-registry.ts').LeaseRegistry | undefined,
}));
vi.mock('../../core/session-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/session-store.ts')>();
  return {
    ...actual,
    SessionStore: class extends actual.SessionStore {
      constructor(...args: ConstructorParameters<typeof actual.SessionStore>) {
        super(...args);
        probe.store = this;
      }
    },
  };
});
vi.mock('../../resources/lease-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../resources/lease-registry.ts')>();
  return {
    ...actual,
    LeaseRegistry: class extends actual.LeaseRegistry {
      constructor(...args: ConstructorParameters<typeof actual.LeaseRegistry>) {
        super(...args);
        probe.registry = this;
      }
    },
  };
});
import { startDaemonRuntime } from './daemon-runtime.ts';

afterEach(() => {
  vi.useRealTimers();
});

const LEASE = {
  tenantId: 'tenant-a',
  runId: 'run-1',
  leaseBackend: 'android-instance',
  leaseProvider: 'limrun',
  ttlMs: 5_000,
} as const;

/** A daemon with an open session whose native close never succeeds and whose idle exit is off. */
async function startWithStuckSession(
  endsInMs: number | undefined,
  cleanup: 'fails' | 'never returns' = 'fails',
) {
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  const stateDir = mkdtempForTestSync('agent-device-attachment-end-');
  const host = createTestHostEnvironment({
    env: {
      ...process.env,
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_CLAIMS_DIR: `${stateDir}/claims`,
      AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
    },
  });
  const inspectFacts = vi.fn(async (device) =>
    cleanup === 'never returns'
      ? await new Promise<never>(() => {})
      : createUnavailableRuntimeFactsForTest(
          device,
          providerRuntimeOwner('limrun', 'fixture'),
          unavailableFact('owner-capability-missing'),
        ),
  );
  const runtime = await startDaemonRuntime({
    host,
    ...(endsInMs === undefined
      ? {}
      : {
          bindAttachment: async () => ({
            host,
            session: 'attached',
            generation: 'g1',
            lease: {
              leaseId: 'a'.repeat(32),
              tenantId: LEASE.tenantId,
              runId: LEASE.runId,
              backend: LEASE.leaseBackend,
            },
            assertCurrent: () => 'a'.repeat(32),
            hostedAttachment: { plugin: 'fixture', input: {} as never },
            endsAt: Date.now() + endsInMs,
          }),
        }),
    composeDeps: daemonRuntimeDepsFixture({
      providerRuntimeIds: ['limrun'],
      deviceRuntimeGateway: {
        ...createLifecycleDeviceRuntimeGatewaySpies().gateway,
        applicationLifecycle: applicationLifecycleResourceFixture(),
        inspectFacts,
      },
      leaseLifecycleProvider: { release: async () => ({ release: 'confirmed' }) },
    }),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  const lease = probe.registry!.allocateLease(LEASE);
  probe.store!.publish('app', { ...makeAndroidSession('app'), appBundleId: 'com.example', lease });
  const appLogPath = path.join(probe.store!.resolveSessionDir('app'), 'app.log');
  fs.mkdirSync(path.dirname(appLogPath), { recursive: true });
  fs.writeFileSync(appLogPath, 'captured line');
  const closed = vi.fn();
  void runtime.closed.then(closed);
  const close = async () => {
    const closing = runtime.close();
    await vi.advanceTimersByTimeAsync(60_000);
    await closing;
  };
  const { logPath } = resolveDaemonPaths(stateDir);
  return { closed, close, inspectFacts, logPath, appLogPath };
}

test('an attachment daemon closes one minute after its end, whatever cleanup still fails', async () => {
  const daemon = await startWithStuckSession(20_000);

  await vi.advanceTimersByTimeAsync(75_000);
  // The lease expired long ago, and its session cleanup has failed on every retry.
  expect(daemon.inspectFacts.mock.calls.length).toBeGreaterThan(3);
  expect(probe.store!.get('app')).toBeDefined();
  expect(daemon.closed).not.toHaveBeenCalled();

  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(daemon.closed).toHaveBeenCalledOnce();
  });
  expect(fs.readFileSync(daemon.logPath, 'utf8')).toContain('daemon_attachment_ended');
  expect(fs.readFileSync(daemon.appLogPath, 'utf8')).toBe('captured line');
});

test('a session cleanup that never returns does not hold the close past its limits', async () => {
  const daemon = await startWithStuckSession(20_000, 'never returns');

  await vi.advanceTimersByTimeAsync(85_000);
  await vi.advanceTimersByTimeAsync(55_000);
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(daemon.closed).toHaveBeenCalledOnce();
  });
  expect(fs.readFileSync(daemon.appLogPath, 'utf8')).toBe('captured line');
});

test('a clock that jumps back does not close an attachment daemon early', async () => {
  const daemon = await startWithStuckSession(20_000);
  vi.setSystemTime(Date.now() - 3_600_000);

  await vi.advanceTimersByTimeAsync(600_000);

  expect(daemon.closed).not.toHaveBeenCalled();
  await daemon.close();
});

test('a local daemon has no such end', async () => {
  const daemon = await startWithStuckSession(undefined);

  await vi.advanceTimersByTimeAsync(3_600_000);

  expect(daemon.closed).not.toHaveBeenCalled();
  await daemon.close();
});
