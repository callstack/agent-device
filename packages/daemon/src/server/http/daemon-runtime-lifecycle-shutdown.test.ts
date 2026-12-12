import {
  ANDROID_EMULATOR,
  deviceClaimFilePath,
  mkdtempForTestSync,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { teardownDaemonSessionForShutdown } from './server-shutdown.ts';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { platformResourceCleanupFixture } from '../../__tests__/support/platform-resource-cleanup-fixture.ts';

const lifecycleEvents = vi.hoisted(() => [] as string[]);

const shutdownProbe = vi.hoisted(() => ({
  store: undefined as import('../../core/session-store.ts').SessionStore | undefined,
  drain: undefined as (() => Promise<void>) | undefined,
  finalize: vi.fn(async () => {}),
  dispatch: undefined as import('@agent-device/daemon').DaemonInvokeFn | undefined,
  closeTimeout: undefined as number | undefined,
}));
vi.mock('../../core/session-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/session-store.ts')>();
  return {
    ...actual,
    SessionStore: class extends actual.SessionStore {
      constructor(...args: ConstructorParameters<typeof actual.SessionStore>) {
        super(...args);
        shutdownProbe.store = this;
      }
    },
  };
});
vi.mock('./server-shutdown.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server-shutdown.ts')>();
  return {
    ...actual,
    closeDaemonServers: async (...args: Parameters<typeof actual.closeDaemonServers>) => {
      await actual.closeDaemonServers(args[0], shutdownProbe.closeTimeout ?? args[1]);
      await shutdownProbe.drain?.();
    },
  };
});
vi.mock('../request-router.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../request-router.ts')>();
  return {
    ...actual,
    createRequestHandler: (...args: Parameters<typeof actual.createRequestHandler>) => {
      const dispatch = actual.createRequestHandler(...args);
      return async (...request: Parameters<typeof dispatch>) =>
        await (shutdownProbe.dispatch ?? dispatch)(...request);
    },
  };
});
vi.mock('../application-lifecycle-recovery.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../application-lifecycle-recovery.ts')>()),
  finalizeDaemonSessionApplicationLifecycle: shutdownProbe.finalize,
}));
const leaseProbe = vi.hoisted(() => ({
  registries: [] as import('../../resources/lease-registry.ts').LeaseRegistry[],
  released: [] as import('@agent-device/contracts/device').DeviceLease[],
}));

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

vi.mock('../provider-lease-expiry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-lease-expiry.ts')>();
  return {
    ...actual,
    createExpiredProviderLeaseReleaser: (
      ...args: Parameters<typeof actual.createExpiredProviderLeaseReleaser>
    ) => {
      const releaser = actual.createExpiredProviderLeaseReleaser(...args);
      return {
        ...releaser,
        release: async (lease: import('@agent-device/contracts/device').DeviceLease) => {
          leaseProbe.released.push(lease);
          await releaser.release(lease);
        },
      };
    },
  };
});

import { commandHostEnvironment } from '@agent-device/host-kit/command';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { acquireDeviceClaim } from '@agent-device/daemon-contracts/device-claims';
import {
  isolatedDeviceClaimStores,
  retainOrphanedDeviceClaims,
} from '../../__tests__/support/device-claim-store.ts';
import {
  applicationLifecycleResourceFixture,
  daemonRuntimeDepsFixture,
} from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { lifecycleDeviceRuntimeGateway } from '../../__tests__/support/test-device-runtime-gateway.ts';
import { getRequestReadOnlyDeadlineMs, getRequestSignal } from '@agent-device/host-kit/request';
import { startDaemonRuntime, startInProcessRuntime } from './daemon-runtime.ts';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';

afterEach(() => {
  lifecycleEvents.length = 0;
  shutdownProbe.drain = undefined;
  shutdownProbe.dispatch = undefined;
  shutdownProbe.closeTimeout = undefined;
  shutdownProbe.finalize.mockReset();
  leaseProbe.registries.length = 0;
  leaseProbe.released.length = 0;
});

test('in-process dispatch binds the runtime host outside the router for idle cleanup', async () => {
  const host = createTestHostEnvironment({
    env: { ...process.env, AGENT_DEVICE_STATE_DIR: mkdtempForTestSync('agent-device-direct-') },
  });
  const runtime = await startInProcessRuntime({ host, composeDeps: daemonRuntimeDepsFixture() });
  shutdownProbe.dispatch = async () => {
    expect(commandHostEnvironment()).toBe(host);
    return { ok: true };
  };
  try {
    expect(await runtime.transport({ command: 'session_list', positionals: [] })).toEqual({
      ok: true,
    });
  } finally {
    await runtime.close();
  }
});

test('in-process cancellation and shutdown only drain work in the owning runtime', async () => {
  const start = () =>
    startInProcessRuntime({
      host: createTestHostEnvironment({
        env: { ...process.env, AGENT_DEVICE_STATE_DIR: mkdtempForTestSync('agent-device-direct-') },
      }),
      composeDeps: daemonRuntimeDepsFixture(),
    });
  const first = await start();
  const second = await start();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const deadlines: (number | undefined)[] = [];
  shutdownProbe.dispatch = async (req) => {
    const id = req.meta?.requestId;
    signals.push(getRequestSignal(id)!);
    deadlines.push(getRequestReadOnlyDeadlineMs(id));
    if (signals.length === 2) entered.resolve();
    await release.promise;
    getRequestSignal(id)?.throwIfAborted();
    return { ok: true };
  };
  const request = { command: 'snapshot', positionals: [], meta: { requestId: 'shared-id' } };
  const abort = new AbortController();
  try {
    const a = first.transport(request, { signal: abort.signal });
    const b = second.transport(request);
    await entered.promise;
    expect(deadlines).toEqual([expect.any(Number), expect.any(Number)]);
    expect(getRequestSignal('shared-id')).toBeUndefined();
    expect(await first.transport(request)).toMatchObject({
      ok: false,
      error: { details: { reason: 'duplicate_request_id' } },
    });
    abort.abort();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    const closing = second.close();
    expect(signals[1]?.aborted).toBe(true);
    release.resolve();
    for (const result of await Promise.all([a, b])) {
      expect(result).toMatchObject({
        ok: false,
        error: { details: { reason: 'request_canceled' } },
      });
    }
    expect((await closing).requests).toEqual({ drained: 1, abandoned: 0 });
    expect(await first.transport(request)).toEqual({ ok: true });
  } finally {
    release.resolve();
    await Promise.all([first.close(), second.close()]);
  }
});

test('an in-process host retains its private lock after abandoning a handler', async () => {
  const stateDir = mkdtempForTestSync('agent-device-direct-abandoned-');
  const { lockPath, infoPath } = resolveDaemonPaths(stateDir);
  const options = {
    host: createTestHostEnvironment({ env: { ...process.env, AGENT_DEVICE_STATE_DIR: stateDir } }),
    composeDeps: daemonRuntimeDepsFixture(),
    shutdownBudgets: { requestDrainMs: 1 },
  };
  const runtime = await startInProcessRuntime(options);
  const release = Promise.withResolvers<void>();
  shutdownProbe.dispatch = async () => {
    await release.promise;
    return { ok: true };
  };
  const pending = runtime.transport({ command: 'snapshot', positionals: [] });
  try {
    expect((await runtime.close()).requests.abandoned).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.existsSync(infoPath)).toBe(false);
    await expect(startInProcessRuntime(options)).rejects.toMatchObject({
      details: { reason: 'daemon_registration_refused', status: 'busy' },
    });
  } finally {
    release.resolve();
    await pending;
  }
});

test('daemon shutdown detaches before session teardown and force-finalizes only after gateway resources', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-lifecycle-shutdown-');
  const startupErrors: string[] = [];
  try {
    const runtime = await startDaemonRuntime({
      composeDeps: daemonRuntimeDepsFixture({
        deviceRuntimeGateway: Object.freeze({
          ...lifecycleDeviceRuntimeGateway,
          applicationLifecycle: applicationLifecycleResourceFixture({
            detachForDaemonShutdown: async () => {
              lifecycleEvents.push('detach');
              // The real diagnostics module, unmocked: what this records is whether a diagnostic
              // raised by the handoff reaches disk at all, which only the shutdown's own scope can
              // decide (#2681).
              const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
              emitDiagnostic({
                level: 'debug',
                phase: 'detach_scope_probe',
                data: { lane: 'physical_coredevice' },
              });
              return [];
            },
            finalizeDaemonShutdown: async () => {
              lifecycleEvents.push('finalize');
              return [];
            },
          }),
          shutdown: async () => {
            lifecycleEvents.push('gateway-shutdown');
          },
        }),
      }),
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: (chunk) => startupErrors.push(chunk) },
      stdout: { write: () => {} },
    });
    expect(runtime, startupErrors.join('')).not.toBeNull();

    await Promise.all([runtime?.close(), runtime?.close()]);

    expect(lifecycleEvents).toEqual(['detach', 'gateway-shutdown', 'finalize']);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a SIGTERM shutdown gives the handoff a diagnostics scope to write its reasons into', async () => {
  // Without the scope, `emitDiagnostic` is a no-op outside a request and every detach reason —
  // including "why did this runner get killed instead of handed off" — disappears with the daemon.
  const stateDir = mkdtempForTestSync('agent-device-daemon-detach-diagnostics-');
  try {
    const runtime = await startDaemonRuntime({
      composeDeps: daemonRuntimeDepsFixture({
        deviceRuntimeGateway: Object.freeze({
          ...lifecycleDeviceRuntimeGateway,
          applicationLifecycle: applicationLifecycleResourceFixture({
            detachForDaemonShutdown: async () => {
              lifecycleEvents.push('detach');
              // The real diagnostics module, unmocked: what this records is whether a diagnostic
              // raised by the handoff reaches disk at all, which only the shutdown's own scope can
              // decide (#2681).
              const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
              emitDiagnostic({
                level: 'debug',
                phase: 'detach_scope_probe',
                data: { lane: 'physical_coredevice' },
              });
              return [];
            },
            finalizeDaemonShutdown: async () => {
              lifecycleEvents.push('finalize');
              return [];
            },
          }),
          shutdown: async () => {
            lifecycleEvents.push('gateway-shutdown');
          },
        }),
      }),
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    expect(runtime).not.toBeNull();

    await runtime?.close();

    const daemonLog = fs.readFileSync(path.join(stateDir, 'daemon.log'), 'utf8');
    expect(daemonLog).toMatch(/"phase":"detach_scope_probe"/);
    expect(daemonLog).toMatch(/"lane":"physical_coredevice"/);
    // The shutdown's one lease and claim summary also runs outside any request.
    expect(daemonLog).toMatch(/"phase":"daemon_shutdown_provider_release_drain"/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

const claimStores = isolatedDeviceClaimStores('daemon-drain-admission-');

test('shutdown includes drain publications, releases their claims and refuses post-snapshot publication', async () => {
  const { stateDir } = claimStores();
  const runtime = await startDaemonRuntime({
    composeDeps: daemonRuntimeDepsFixture({
      deviceRuntimeGateway: Object.freeze({
        ...lifecycleDeviceRuntimeGateway,
        applicationLifecycle: applicationLifecycleResourceFixture({
          detachForDaemonShutdown: async () => {
            lifecycleEvents.push('detach');
            // The real diagnostics module, unmocked: what this records is whether a diagnostic
            // raised by the handoff reaches disk at all, which only the shutdown's own scope can
            // decide (#2681).
            const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
            emitDiagnostic({
              level: 'debug',
              phase: 'detach_scope_probe',
              data: { lane: 'physical_coredevice' },
            });
            return [];
          },
          finalizeDaemonShutdown: async () => {
            lifecycleEvents.push('finalize');
            return [];
          },
        }),
        shutdown: async () => {
          lifecycleEvents.push('gateway-shutdown');
        },
      }),
    }),
    host: createTestHostEnvironment({
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      },
    }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
  });
  try {
    expect(runtime).not.toBeNull();
    const store = shutdownProbe.store!;
    const acquired = await acquireDeviceClaim({
      env: process.env,
      device: ANDROID_EMULATOR,
      session: 'draining',
      workspace: stateDir,
      stateDir,
      reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
    });
    if (acquired.status !== 'acquired') throw new Error('Expected acquired claim');
    const session = {
      name: 'draining',
      device: ANDROID_EMULATOR,
      createdAt: Date.now(),
      actions: [],
      deviceClaim: acquired.ownership,
    };
    shutdownProbe.drain = async () => {
      store.publish('draining', session);
    };
    let refusal: unknown;
    shutdownProbe.finalize.mockImplementationOnce(async () => {
      try {
        store.publish('late', { ...session, name: 'late' });
      } catch (error) {
        refusal = error;
      }
    });
    await runtime!.close();
    expect(shutdownProbe.finalize).toHaveBeenCalledOnce();
    expect(refusal).toMatchObject({ details: { reason: 'daemon_shutting_down' } });
    expect(store.lookup('draining')).toBeUndefined();
    expect(store.lookup('late')).toBeUndefined();
    expect(fs.existsSync(deviceClaimFilePath(acquired.ownership.deviceKey))).toBe(false);
  } finally {
    await runtime?.close();
  }
});

test('shutdown joins dispatch completion after force-closing the client before taking its snapshot', async () => {
  const { stateDir } = claimStores();
  const runtime = await startDaemonRuntime({
    composeDeps: daemonRuntimeDepsFixture({
      deviceRuntimeGateway: Object.freeze({
        ...lifecycleDeviceRuntimeGateway,
        applicationLifecycle: applicationLifecycleResourceFixture({
          detachForDaemonShutdown: async () => {
            lifecycleEvents.push('detach');
            // The real diagnostics module, unmocked: what this records is whether a diagnostic
            // raised by the handoff reaches disk at all, which only the shutdown's own scope can
            // decide (#2681).
            const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
            emitDiagnostic({
              level: 'debug',
              phase: 'detach_scope_probe',
              data: { lane: 'physical_coredevice' },
            });
            return [];
          },
          finalizeDaemonShutdown: async () => {
            lifecycleEvents.push('finalize');
            return [];
          },
        }),
        shutdown: async () => {
          lifecycleEvents.push('gateway-shutdown');
        },
      }),
    }),
    host: createTestHostEnvironment({
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      },
    }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let closed!: () => void;
  const serversClosed = new Promise<void>((resolve) => {
    closed = resolve;
  });
  let request: Promise<unknown> | undefined;
  let shutdown: Promise<unknown> | undefined;
  try {
    expect(runtime).not.toBeNull();
    const store = shutdownProbe.store!;
    const acquired = await acquireDeviceClaim({
      env: process.env,
      device: ANDROID_EMULATOR,
      session: 'dispatching',
      workspace: stateDir,
      stateDir,
      reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
    });
    if (acquired.status !== 'acquired') throw new Error('Expected acquired claim');
    let publicationError: unknown;
    shutdownProbe.dispatch = async () => {
      entered();
      await held;
      try {
        store.publish('dispatching', {
          name: 'dispatching',
          device: ANDROID_EMULATOR,
          createdAt: Date.now(),
          actions: [],
          deviceClaim: acquired.ownership,
        });
      } catch (error) {
        publicationError = error;
      }
      return { ok: true };
    };
    request = fetch(`http://127.0.0.1:${runtime!.httpPort}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${runtime!.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'dispatching-open',
        method: 'agent_device.command',
        params: { session: 'dispatching', command: 'open', positionals: [], flags: {} },
      }),
    })
      .then(async (response) => await response.text())
      .catch((error: unknown) => error);
    await started;
    shutdownProbe.closeTimeout = 1;
    shutdownProbe.drain = async () => {
      closed();
    };
    shutdown = runtime!.close();
    await serversClosed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(lifecycleEvents).not.toContain('detach');
    expect(shutdownProbe.finalize).not.toHaveBeenCalled();
    release();
    await shutdown;
    await request;
    expect(publicationError).toBeUndefined();
    expect(shutdownProbe.finalize).toHaveBeenCalledOnce();
    expect(store.lookup('dispatching')).toBeUndefined();
    expect(fs.existsSync(deviceClaimFilePath(acquired.ownership.deviceKey))).toBe(false);
  } finally {
    release();
    await request;
    await shutdown;
    await runtime?.close();
  }
});
test.each([false, true])(
  'shutdown forwards only the addressed lifetime’s runtime hints, retired=%s',
  async (retired) => {
    const sessionStore = makeSessionStore('shutdown-scoped-hints-');
    const address = 'cwd:shutdown-hints:default';
    const ref = sessionStore.publish(address, makeIosSession('default'));
    const publicRef = sessionStore.publish('default', makeIosSession('default'));
    sessionStore.setRuntimeHints(
      address,
      { metroHost: 'scoped.example', metroPort: 8082 },
      'com.example.bound',
    );
    sessionStore.setRuntimeHints('default', { metroHost: 'public.example', metroPort: 8083 });
    let successor;
    if (retired) {
      sessionStore.retire(ref);
      successor = sessionStore.publish(address, makeIosSession('default'));
      sessionStore.setRuntimeHints(address, { metroHost: 'successor.example', metroPort: 8084 });
    }
    const finalizeApplicationLifecycle = vi.fn(async () => {});

    await teardownDaemonSessionForShutdown({
      ref,
      sessionStore,
      stderr: { write: () => {} },
      finalizeApplicationLifecycle,
      platformCleanup: platformResourceCleanupFixture(),
    });

    expect(finalizeApplicationLifecycle).toHaveBeenCalledWith(ref.session, {
      appId: retired ? undefined : 'com.example.bound',
      values: retired ? {} : { metroHost: 'scoped.example', metroPort: '8082' },
    });
    expect(sessionStore.resolveCurrent(publicRef)).toBe(publicRef.session);
    expect(sessionStore.getRuntimeHints('default')?.hints).toEqual({
      metroHost: 'public.example',
      metroPort: 8083,
    });
    if (successor) {
      expect(sessionStore.resolveCurrent(successor)).toBe(successor.session);
      expect(sessionStore.getRuntimeHints(address)?.hints).toEqual({
        metroHost: 'successor.example',
        metroPort: 8084,
      });
    } else {
      expect(sessionStore.lookup(address)).toBeUndefined();
    }
  },
);

test('daemon shutdown releases a session lease whose session teardown rejects', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-session-lease-shutdown-');
  const runtime = await startDaemonRuntime({
    composeDeps: daemonRuntimeDepsFixture({
      deviceRuntimeGateway: Object.freeze({
        ...lifecycleDeviceRuntimeGateway,
        applicationLifecycle: applicationLifecycleResourceFixture({
          detachForDaemonShutdown: async () => {
            lifecycleEvents.push('detach');
            // The real diagnostics module, unmocked: what this records is whether a diagnostic
            // raised by the handoff reaches disk at all, which only the shutdown's own scope can
            // decide (#2681).
            const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
            emitDiagnostic({
              level: 'debug',
              phase: 'detach_scope_probe',
              data: { lane: 'physical_coredevice' },
            });
            return [];
          },
          finalizeDaemonShutdown: async () => {
            lifecycleEvents.push('finalize');
            return [];
          },
        }),
        shutdown: async () => {
          lifecycleEvents.push('gateway-shutdown');
        },
      }),
    }),
    host: createTestHostEnvironment({
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      },
    }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
  });
  const [leaseRegistry] = leaseProbe.registries;
  const lease = leaseRegistry!.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'limrun',
  });
  shutdownProbe.store!.publish('bound', {
    ...makeIosSession('bound'),
    lease: {
      backend: lease.backend,
      leaseId: lease.leaseId,
      tenantId: lease.tenantId,
      runId: lease.runId,
    },
  });
  shutdownProbe.finalize.mockRejectedValueOnce(new Error('teardown failed'));

  await runtime?.close();

  expect(shutdownProbe.finalize).toHaveBeenCalledOnce();
  expect(leaseProbe.released).toEqual([lease]);
  expect(leaseRegistry!.listActiveLeases()).toEqual([]);
});

test('daemon shutdown releases a retainOnClose lease that no session holds', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-retained-lease-shutdown-');
  try {
    const runtime = await startDaemonRuntime({
      composeDeps: daemonRuntimeDepsFixture({
        deviceRuntimeGateway: Object.freeze({
          ...lifecycleDeviceRuntimeGateway,
          applicationLifecycle: applicationLifecycleResourceFixture({
            detachForDaemonShutdown: async () => {
              lifecycleEvents.push('detach');
              // The real diagnostics module, unmocked: what this records is whether a diagnostic
              // raised by the handoff reaches disk at all, which only the shutdown's own scope can
              // decide (#2681).
              const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
              emitDiagnostic({
                level: 'debug',
                phase: 'detach_scope_probe',
                data: { lane: 'physical_coredevice' },
              });
              return [];
            },
            finalizeDaemonShutdown: async () => {
              lifecycleEvents.push('finalize');
              return [];
            },
          }),
          shutdown: async () => {
            lifecycleEvents.push('gateway-shutdown');
          },
        }),
      }),
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    expect(runtime).not.toBeNull();
    const [leaseRegistry] = leaseProbe.registries;
    const lease = leaseRegistry!.allocateLease({
      tenantId: 'tenant-a',
      runId: 'run-1',
      leaseProvider: 'limrun',
      retainOnClose: true,
    });

    await runtime?.close();

    expect(leaseProbe.released).toEqual([lease]);
    expect(leaseRegistry!.listActiveLeases()).toEqual([]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a lease-expiry sweep that throws is recorded instead of rejecting unhandled', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-sweep-failure-');
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
  let sweep: { mockRestore(): void } | undefined;
  try {
    runtime = await startDaemonRuntime({
      composeDeps: daemonRuntimeDepsFixture(),
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    expect(runtime).not.toBeNull();
    const [leaseRegistry] = leaseProbe.registries;
    sweep = vi.spyOn(leaseRegistry!, 'consumeExpiredLeases').mockImplementation(() => {
      throw new Error('lease registry corrupted');
    });

    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(leaseRegistry!.consumeExpiredLeases).toHaveBeenCalled();
    // Shutdown consumes expired leases too, so the throwing sweep is restored before close.
    sweep.mockRestore();
    await runtime?.close();
    runtime = undefined;

    expect(unhandled).not.toHaveBeenCalled();
    const daemonLog = fs.readFileSync(path.join(stateDir, 'daemon.log'), 'utf8');
    expect(daemonLog).toMatch(/"phase":"lease_expiry_sweep_failed"/);
    expect(daemonLog).toMatch(/lease registry corrupted/);
  } finally {
    vi.useRealTimers();
    sweep?.mockRestore();
    await runtime?.close();
    process.off('unhandledRejection', unhandled);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
