import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { AppError } from '@agent-device/kernel/errors';
import { markRequestCanceled } from '@agent-device/host-kit/request';
import {
  webSessionDevice,
  type DeviceInfo,
  type WebSessionIdentity,
} from '@agent-device/kernel/device';
import {
  WEB_DESKTOP_DEVICE,
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { getResolveTargetDeviceMock } from '../../__tests__/support/request-router-dispatch-mocks.ts';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { replayScriptSourceBundleFor } from '../../__tests__/support/replay-script-source-fixture.ts';
import { makeSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { seedWebSessionIdentity } from '../../__tests__/support/web-session-request-fixture.ts';
import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { platformResourceCleanupFixture } from '../../__tests__/support/platform-resource-cleanup-fixture.ts';
import { resolveCommandDevice } from '../../resources/session-device-resolution.ts';
import { resolveRequestExecutionLockPlan } from '../request-binding.ts';
import { createDaemonHttpServer } from '../http/http-server.ts';
import { methodToDaemonRequest } from '../http/http-rpc-methods.ts';

vi.mock('../../core/device/device-ready.ts', () => ({ ensureDeviceReady: vi.fn(async () => {}) }));

const mockResolveTargetDevice = vi.mocked(getResolveTargetDeviceMock());

beforeEach(() => {
  mockResolveTargetDevice.mockReset();
});

const webSessionResolution = async (
  _flags: unknown,
  options?: { webSession?: WebSessionIdentity },
): Promise<DeviceInfo> =>
  options?.webSession
    ? webSessionDevice(WEB_DESKTOP_DEVICE, options.webSession)
    : WEB_DESKTOP_DEVICE;

function freshWebRequest(
  command: 'batch' | 'replay',
  session: string,
  replayPath: string,
): DaemonRequest {
  const flags =
    command === 'batch'
      ? {
          platform: 'web' as const,
          batchSteps: [{ command: 'open', positionals: ['about:blank'] }],
        }
      : { platform: 'web' as const, replayScriptSource: replayScriptSourceBundleFor(replayPath) };
  return {
    token: 'test-token',
    session,
    command,
    positionals: command === 'replay' ? [replayPath] : [],
    flags,
    meta: { requestId: `req-${command}-${session}`, sessionExplicit: true },
  };
}

test.each(['batch', 'replay'] as const)(
  'two fresh web %s requests of different sessions lock their own devices and run in parallel',
  async (command) => {
    mockResolveTargetDevice.mockImplementation(webSessionResolution);
    const root = mkdtempForTestSync('agent-device-router-web-parallel-');
    const replayPath = path.join(root, 'flow.ad');
    fs.writeFileSync(replayPath, 'context platform=web\nopen about:blank\n');
    const claimsDir = mkdtempForTestSync('agent-device-router-web-parallel-claims-');
    vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', claimsDir);
    const sessionStore = makeSessionStore('agent-device-router-web-parallel-');
    try {
      const names = ['web-a', 'web-b'];
      for (const name of names) {
        const { keys } = await resolveRequestExecutionLockPlan({
          // The scope seeds this identity for every real request; this call reaches lock planning
          // directly, so it states the fact the scope would have added.
          req: seedWebSessionIdentity(freshWebRequest(command, name, replayPath)),
          sessionName: name,
          sessionStore,
        });
        expect(keys).toEqual([
          `session:${name}`,
          `device:${WEB_DESKTOP_DEVICE.id}:session:p_${name}`,
        ]);
      }

      // A run binds its device while it holds its locks and waits there until the other session
      // has bound its own: a run that held the shared host device would keep the other from
      // starting, and neither would finish.
      const bound = new Set<string>();
      let bothBound!: () => void;
      const both = new Promise<void>((resolve) => (bothBound = resolve));
      const handler = createRequestHandler({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
        token: 'test-token',
        sessionStore,
        leaseRegistry: new LeaseRegistry(),
        deviceRuntimeGateway: {
          ...lifecycleDeviceRuntimeGateway,
          bind: async (request) => {
            bound.add(request.device.id);
            if (bound.size >= names.length) bothBound();
            await both;
            return await lifecycleDeviceRuntimeGateway.bind(request);
          },
        },
        deviceInventoryGateways: createTestDeviceInventoryGateways(),
        trackDownloadableArtifact: () => 'artifact-id',
      });
      const pending = names.map((name) => handler(freshWebRequest(command, name, replayPath)));
      // A request that ends before it binds releases the other one's wait, so its failure reaches
      // the assertions below instead of hanging the test.
      for (const response of pending) response.then(bothBound, bothBound);
      const responses = await Promise.all(pending);

      for (const response of responses) expect(response).toMatchObject({ ok: true });
      expect([...bound].sort()).toEqual(
        names.map((name) => `${WEB_DESKTOP_DEVICE.id}:session:p_${name}`),
      );
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(claimsDir, { recursive: true, force: true });
    }
  },
);

function createOpenHandler(
  sessionStore: ReturnType<typeof makeSessionStore>,
  leaseRegistry = new LeaseRegistry(),
  deviceRuntimeGateway: typeof lifecycleDeviceRuntimeGateway = lifecycleDeviceRuntimeGateway,
) {
  return createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry,
    deviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
}

function openWebRequest(session: string): DaemonRequest {
  return {
    token: 'test-token',
    session,
    command: 'open',
    positionals: ['about:blank'],
    flags: { platform: 'web' },
    meta: { requestId: `req-open-${JSON.stringify(session)}` },
  };
}

test('remote web open is refused before a browser runtime binds', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const store = makeSessionStore('agent-device-remote-web-denied-');
  let binds = 0;
  const handler = createOpenHandler(store, new LeaseRegistry(), {
    ...lifecycleDeviceRuntimeGateway,
    bind: async (request) => {
      binds += 1;
      return await lifecycleDeviceRuntimeGateway.bind(request);
    },
  });

  const result = await handler({
    ...openWebRequest('remote-web'),
    internal: { publicNetworkOnly: true },
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      details: { reason: 'remote_web_public_network_unenforced' },
    },
  });
  expect(binds).toBe(0);
  expect(store.toArray()).toEqual([]);
});

test('remote web open binds only with a confined provider scope', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const store = makeSessionStore('agent-device-remote-web-confined-');
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore: store,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
    requestPlatformProviders: {
      hasConfiguredResolvers: true,
      run: async (_context, task) => await task({ confinedWebProvider: true }),
    },
  });
  const result = await handler({
    ...openWebRequest('remote-web-confined'),
    internal: { publicNetworkOnly: true },
  });
  expect(result).toMatchObject({ ok: true });
});

test.each(['navigation failure', 'cancellation'] as const)(
  'an unpublished confined open rolls back on %s',
  async (outcome) => {
    mockResolveTargetDevice.mockImplementation(webSessionResolution);
    const store = makeSessionStore('agent-device-confined-web-rollback-');
    const req = openWebRequest(outcome === 'cancellation' ? 'canceled-web' : 'failed-web');
    const platformResourceCleanup = platformResourceCleanupFixture();
    const openApplication = vi.fn(async () => {
      if (outcome === 'navigation failure') {
        throw new AppError('COMMAND_FAILED', 'Navigation failed');
      }
      markRequestCanceled(req.meta?.requestId);
      return { timing: {} };
    });
    const handler = createRequestHandler({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      token: 'test-token',
      sessionStore: store,
      leaseRegistry: new LeaseRegistry(),
      deviceRuntimeGateway: {
        ...lifecycleDeviceRuntimeGateway,
        bind: async (request) => {
          const bound = await lifecycleDeviceRuntimeGateway.bind(request);
          return { ...bound, operations: { ...bound.operations, openApplication } };
        },
      },
      deviceInventoryGateways: createTestDeviceInventoryGateways(),
      platformResourceCleanup,
      trackDownloadableArtifact: () => 'artifact-id',
      requestPlatformProviders: {
        hasConfiguredResolvers: true,
        run: async (_context, task) => await task({ confinedWebProvider: true }),
      },
    });
    const result = await handler({ ...req, internal: { publicNetworkOnly: true } });
    expect(result).toMatchObject({ ok: false });
    expect(openApplication).toHaveBeenCalledOnce();
    expect(store.toArray()).toEqual([]);
    expect(platformResourceCleanup.closeManagedBrowser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        device: expect.objectContaining({ platform: 'web' }),
        publicNetworkOnly: true,
      }),
    );
  },
);

test('a confined session remains available for a retried close after backend failure', async () => {
  const store = makeSessionStore('agent-device-confined-web-close-retry-');
  const name = 'confined-web';
  store.publish(name, {
    ...makeSession(name, { device: WEB_DESKTOP_DEVICE }),
    webConfinement: 'public-network',
  });
  const closeApplication = vi.fn(async () => {});
  closeApplication.mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'Close unconfirmed'));
  const handler = createOpenHandler(store, new LeaseRegistry(), {
    ...lifecycleDeviceRuntimeGateway,
    bind: async (request) => {
      const bound = await lifecycleDeviceRuntimeGateway.bind(request);
      return { ...bound, operations: { ...bound.operations, closeApplication } };
    },
  });
  const request = {
    ...openWebRequest(name),
    command: 'close',
    positionals: [],
    flags: {},
  } satisfies DaemonRequest;

  expect(await handler(request)).toMatchObject({ ok: false });
  expect(store.get(name)).toMatchObject({ webConfinement: 'public-network' });
  expect(await handler(request)).toMatchObject({ ok: true });
  expect(closeApplication).toHaveBeenCalledTimes(2);
  expect(store.get(name)).toBeUndefined();
});

test('remote requests cannot adopt an existing local web session', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const store = makeSessionStore('agent-device-remote-web-existing-');
  store.publish('existing-web', makeSession('existing-web', { device: WEB_DESKTOP_DEVICE }));
  let binds = 0;
  const handler = createOpenHandler(store, new LeaseRegistry(), {
    ...lifecycleDeviceRuntimeGateway,
    bind: async (request) => {
      binds += 1;
      return await lifecycleDeviceRuntimeGateway.bind(request);
    },
  });

  const result = await handler({
    token: 'test-token',
    session: 'existing-web',
    command: 'snapshot',
    positionals: [],
    flags: {},
    meta: { requestId: 'remote-existing-web', sessionExplicit: true },
    internal: { publicNetworkOnly: true },
  });
  expect(result).toMatchObject({
    ok: false,
    error: { details: { reason: 'remote_web_session_confinement_mismatch' } },
  });
  expect(binds).toBe(0);
});

test('local requests cannot adopt an existing confined web session', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const store = makeSessionStore('agent-device-confined-web-existing-');
  store.publish('confined-web', {
    ...makeSession('confined-web', { device: WEB_DESKTOP_DEVICE }),
    webConfinement: 'public-network',
  });
  const handler = createOpenHandler(store);
  const result = await handler({
    token: 'test-token',
    session: 'confined-web',
    command: 'snapshot',
    positionals: [],
    flags: {},
    meta: { requestId: 'local-existing-confined-web', sessionExplicit: true },
  });
  expect(result).toMatchObject({
    ok: false,
    error: { details: { reason: 'remote_web_session_confinement_mismatch' } },
  });
});

test('a queued local request cannot adopt a confined session published while it waits', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const store = makeSessionStore('agent-device-confined-web-race-');
  let releaseOpen!: () => void;
  let signalOpenBound!: () => void;
  let firstBind = true;
  const openBound = new Promise<void>((resolve) => {
    signalOpenBound = resolve;
  });
  const holdOpen = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore: store,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: {
      ...lifecycleDeviceRuntimeGateway,
      bind: async (request) => {
        if (firstBind) {
          firstBind = false;
          signalOpenBound();
          await holdOpen;
        }
        return await lifecycleDeviceRuntimeGateway.bind(request);
      },
    },
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
    requestPlatformProviders: {
      hasConfiguredResolvers: true,
      run: async (_context, task) => await task({ confinedWebProvider: true }),
    },
  });
  const opening = handler({
    ...openWebRequest('raced-web'),
    meta: { requestId: 'confined-open', sessionExplicit: true },
    internal: { publicNetworkOnly: true },
  });
  await openBound;
  const local = handler({
    token: 'test-token',
    session: 'raced-web',
    command: 'snapshot',
    positionals: [],
    flags: {},
    meta: { requestId: 'local-after-open', sessionExplicit: true },
  });
  releaseOpen();
  expect(await opening).toMatchObject({ ok: true });
  expect(await local).toMatchObject({
    ok: false,
    error: { details: { reason: 'remote_web_session_confinement_mismatch' } },
  });
});

test('remote close can release an existing web session', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const store = makeSessionStore('agent-device-remote-web-close-');
  store.publish('existing-web', makeSession('existing-web', { device: WEB_DESKTOP_DEVICE }));
  const handler = createOpenHandler(store);

  const result = await handler({
    token: 'test-token',
    session: 'existing-web',
    command: 'close',
    positionals: [],
    flags: {},
    meta: { requestId: 'remote-close-web', sessionExplicit: true },
    internal: { publicNetworkOnly: true },
  });
  expect(result).toMatchObject({ ok: true });
  expect(store.get('existing-web')).toBeUndefined();
});

test('implicit web sessions isolate workspaces and retain their device on follow-up requests', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const claimsDir = mkdtempForTestSync('agent-device-web-workspace-claims-');
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', claimsDir);
  const roots = [mkdtempForTestSync('web-workspace-a-'), mkdtempForTestSync('web-workspace-b-')];
  const store = makeSessionStore('agent-device-web-workspace-');
  const bound: string[] = [];
  const handler = createOpenHandler(store, new LeaseRegistry(), {
    ...lifecycleDeviceRuntimeGateway,
    bind: async (request) => {
      bound.push(request.device.id);
      return lifecycleDeviceRuntimeGateway.bind(request);
    },
  });
  const request = (cwd: string) => ({
    ...openWebRequest('default'),
    meta: { cwd, requestId: `web-${cwd}` },
  });
  try {
    const responses = await Promise.all(roots.map((root) => handler(request(root))));
    expect(responses).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    expect(new Set(bound).size).toBe(2);
    for (const id of bound) {
      expect(id).toMatch(/^agent-browser-chrome:session:w_[0-9a-f]{16}$/);
      expect(Buffer.byteLength(id.split(':session:')[1]!)).toBeLessThanOrEqual(32);
    }
    const first = responses[0]!;
    if (!first.ok) throw new Error('First workspace open failed');
    expect(await handler(request(roots[0]!))).toMatchObject({
      ok: true,
      data: { id: (first.data as DeviceInfo).id },
    });
    const foreign = createOpenHandler(makeSessionStore('agent-device-web-workspace-foreign-'));
    expect(await foreign(request(roots[0]!))).toMatchObject({
      ok: false,
      error: { code: 'DEVICE_IN_USE' },
    });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(claimsDir, { recursive: true, force: true });
  }
});

test.each(['batch', 'replay'] as const)(
  'an implicit web %s carries its workspace identity into nested steps',
  async (command) => {
    mockResolveTargetDevice.mockImplementation(webSessionResolution);
    const root = mkdtempForTestSync('web-workspace-nested-');
    const replayPath = path.join(root, 'flow.ad');
    fs.writeFileSync(replayPath, 'context platform=web\nopen about:blank\n');
    const bound: string[] = [];
    const handler = createOpenHandler(
      makeSessionStore('web-workspace-nested-store-'),
      new LeaseRegistry(),
      {
        ...lifecycleDeviceRuntimeGateway,
        bind: async (request) => {
          bound.push(request.device.id);
          return lifecycleDeviceRuntimeGateway.bind(request);
        },
      },
    );
    const req = freshWebRequest(command, 'default', replayPath);
    const response = await handler({ ...req, meta: { cwd: root, requestId: `nested-${command}` } });
    expect(response).toMatchObject({ ok: true });
    expect(bound.length).toBeGreaterThan(0);
    expect(new Set(bound).size).toBe(1);
    expect(bound[0]).toMatch(/^agent-browser-chrome:session:w_[0-9a-f]{16}$/);
  },
);

test.each([
  ['', true],
  ['   ', true],
  ['', false],
])(
  'a fresh web open with the blank session name %j (explicit: %s) is refused and opens no browser',
  async (session, sessionExplicit) => {
    mockResolveTargetDevice.mockImplementation(webSessionResolution);
    const sessionStore = makeSessionStore('agent-device-router-web-blank-');
    const bind = vi.fn<(typeof lifecycleDeviceRuntimeGateway)['bind']>((request) =>
      lifecycleDeviceRuntimeGateway.bind(request),
    );

    const response = await createOpenHandler(sessionStore, new LeaseRegistry(), {
      ...lifecycleDeviceRuntimeGateway,
      bind,
    })({
      ...openWebRequest(session),
      meta: { cwd: mkdtempForTestSync('web-blank-workspace-'), sessionExplicit },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGS', details: { reason: 'web_session_name_invalid' } },
    });
    expect(bind).not.toHaveBeenCalled();
    expect(sessionStore.toArray()).toEqual([]);
  },
);

test.each(['batch', 'replay'] as const)(
  'a fresh web %s with an empty session name is refused and binds no browser',
  async (command) => {
    mockResolveTargetDevice.mockImplementation(webSessionResolution);
    const root = mkdtempForTestSync('agent-device-router-web-blank-nested-');
    const replayPath = path.join(root, 'flow.ad');
    fs.writeFileSync(replayPath, 'context platform=web\nopen about:blank\n');
    const sessionStore = makeSessionStore('agent-device-router-web-blank-nested-');
    const bound: string[] = [];
    const handler = createRequestHandler({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      token: 'test-token',
      sessionStore,
      leaseRegistry: new LeaseRegistry(),
      deviceRuntimeGateway: {
        ...lifecycleDeviceRuntimeGateway,
        bind: async (request) => {
          bound.push(request.device.id);
          return await lifecycleDeviceRuntimeGateway.bind(request);
        },
      },
      deviceInventoryGateways: createTestDeviceInventoryGateways(),
      trackDownloadableArtifact: () => 'artifact-id',
    });

    const response = await handler(freshWebRequest(command, '', replayPath));

    expect(response).toMatchObject({
      ok: false,
      error: {
        code: command === 'replay' ? 'REPLAY_DIVERGENCE' : 'INVALID_ARGS',
        details: { reason: 'web_session_name_invalid' },
      },
    });
    expect(bound).toEqual([]);
    expect(sessionStore.toArray()).toEqual([]);
  },
);

test('an HTTP RPC open with an empty session name is refused and opens no browser', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const sessionStore = makeSessionStore('agent-device-router-web-blank-rpc-');
  const server = await createDaemonHttpServer({
    token: 'test-token',
    handleRequest: createOpenHandler(sessionStore),
    env: {},
    cwd: mkdtempForTestSync('agent-device-router-web-blank-rpc-cwd-'),
  });
  try {
    const base = `http://127.0.0.1:${await listenOnLoopback(server)}`;
    const reply = await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'blank-open',
        method: 'agent_device.command',
        params: {
          command: 'open',
          session: '',
          positionals: ['about:blank'],
          flags: { platform: 'web' },
        },
      }),
    });

    expect(await reply.json()).toMatchObject({
      error: { data: { code: 'INVALID_ARGS', details: { reason: 'web_session_name_invalid' } } },
    });
    expect(sessionStore.toArray()).toEqual([]);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('an open with an empty session name does not reopen the default web session', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const sessionStore = makeSessionStore('agent-device-router-web-blank-reuse-');
  sessionStore.publish(
    'default',
    makeSession('default', { device: webSessionDevice(WEB_DESKTOP_DEVICE, { name: 'default' }) }),
  );

  const response = await createOpenHandler(sessionStore)(openWebRequest(''));

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS', details: { reason: 'web_session_name_invalid' } },
  });
  expect(sessionStore.get('default')?.actions).toEqual([]);
});

test.each(['', '   '])(
  'a tenant-isolated web open with the blank session name %j is refused and drives no default browser',
  async (session) => {
    mockResolveTargetDevice.mockImplementation(webSessionResolution);
    const sessionStore = makeSessionStore('agent-device-router-web-tenant-blank-');
    const leaseRegistry = new LeaseRegistry();
    const lease = leaseRegistry.allocateLease({
      tenantId: 'tenant-1',
      runId: 'run-1',
      leaseBackend: 'ios-simulator',
    });

    const response = await createOpenHandler(
      sessionStore,
      leaseRegistry,
    )({
      ...openWebRequest(session),
      meta: {
        requestId: `req-open-tenant-blank-${JSON.stringify(session)}`,
        tenantId: 'tenant-1',
        runId: 'run-1',
        leaseId: lease.leaseId,
        leaseBackend: 'ios-simulator',
        sessionIsolation: 'tenant',
      },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGS', details: { reason: 'web_session_name_invalid' } },
    });
    expect(sessionStore.toArray()).toEqual([]);
  },
);

test('two tenants using one web session name each open their own browser, and one tenant conflicts with itself', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  const claimsDir = mkdtempForTestSync('agent-device-router-web-tenant-claims-');
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', claimsDir);
  const sessionStore = makeSessionStore('agent-device-router-web-tenant-');
  const leaseRegistry = new LeaseRegistry();
  const handler = createOpenHandler(sessionStore, leaseRegistry);
  // Web is admitted under a lease of any other backend: admission does not compare the two.
  const leases = new Map(
    ['tenant-1', 'tenant-2'].map((tenantId) => [
      tenantId,
      leaseRegistry.allocateLease({ tenantId, runId: 'run-1', leaseBackend: 'ios-simulator' }),
    ]),
  );
  const tenantOpen = (tenantId: string, name: string, leaseId = leases.get(tenantId)!.leaseId) => ({
    ...openWebRequest(name),
    meta: {
      requestId: `req-open-${tenantId}-${name}`,
      tenantId,
      runId: 'run-1',
      leaseId,
      leaseBackend: 'ios-simulator' as const,
      sessionIsolation: 'tenant' as const,
    },
  });
  // The first 12 hex characters of the sha256 of each tenant id, written out so the test fails if
  // the backend key derivation changes.
  const tenantKeyHash: Record<string, string> = {
    'tenant-1': '0a96abb33b07',
    'tenant-2': 'e12e79d593ae',
  };
  const deviceId = (tenantId: string, name: string) =>
    `${WEB_DESKTOP_DEVICE.id}:session:t_${tenantKeyHash[tenantId]}_${name}`;
  try {
    const [first, second] = await Promise.all([
      handler(tenantOpen('tenant-1', 'shop')),
      handler(tenantOpen('tenant-2', 'shop')),
    ]);

    expect(first).toMatchObject({ ok: true, data: { id: deviceId('tenant-1', 'shop') } });
    expect(second).toMatchObject({ ok: true, data: { id: deviceId('tenant-2', 'shop') } });
    expect(deviceId('tenant-1', 'shop')).not.toBe(deviceId('tenant-2', 'shop'));
    expect(sessionStore.get('tenant-1:shop')?.device.id).toBe(deviceId('tenant-1', 'shop'));
    expect(sessionStore.get('tenant-2:shop')?.device.id).toBe(deviceId('tenant-2', 'shop'));

    // Another daemon on the host shares the claims: the same tenant and name is refused, and
    // another name under the same tenant opens beside it.
    const foreignLeases = new LeaseRegistry();
    for (const [tenantId, lease] of leases) {
      foreignLeases.allocateLease({
        tenantId,
        runId: 'run-1',
        leaseBackend: 'ios-simulator',
        leaseId: lease.leaseId,
      });
    }
    const foreign = createOpenHandler(
      makeSessionStore('agent-device-router-web-tenant-foreign-'),
      foreignLeases,
    );
    expect(await foreign(tenantOpen('tenant-1', 'shop'))).toMatchObject({
      ok: false,
      error: { code: 'DEVICE_IN_USE' },
    });
    expect(await foreign(tenantOpen('tenant-1', 'cart'))).toMatchObject({
      ok: true,
      data: { id: deviceId('tenant-1', 'cart') },
    });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(claimsDir, { recursive: true, force: true });
  }
});

test('a sessionless web command locks the implicit default session device it binds, never the host', async () => {
  mockResolveTargetDevice.mockImplementation(webSessionResolution);
  // The RPC boundary names the session `default` for a request that carries none.
  const req: DaemonRequest = {
    ...methodToDaemonRequest(
      'agent_device.command',
      {
        token: 'test-token',
        command: 'snapshot',
        positionals: [],
        flags: { platform: 'web' },
        meta: { requestId: 'req-snapshot-sessionless' },
      },
      {},
    ),
    internal: { webSession: { name: 'default' } },
  };
  const sessionStore = makeSessionStore('agent-device-router-web-sessionless-');

  const plan = await resolveRequestExecutionLockPlan({
    req,
    sessionName: req.session,
    sessionStore,
  });
  const bound = await resolveCommandDevice({
    session: undefined,
    req,
    env: process.env,
    platformServices: daemonPlatformServicesFixture(),
  });

  const implicitDeviceId = `${WEB_DESKTOP_DEVICE.id}:session:p_default`;
  expect(req.session).toBe('default');
  expect(plan.deviceId).toBe(implicitDeviceId);
  expect(plan.keys).toEqual(['session:default', `device:${implicitDeviceId}`]);
  expect(bound.id).toBe(implicitDeviceId);
  expect(bound.id).not.toBe(WEB_DESKTOP_DEVICE.id);
});
