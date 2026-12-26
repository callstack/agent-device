import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { withRequestDeadline } from '@agent-device/host-kit/request';
import { legacyDispatchCapture } from '../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import { beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';

import path from 'node:path';
import { getResolveTargetDeviceMock } from '../../__tests__/support/request-router-dispatch-mocks.ts';
import { createTouchCommandSurface } from '../../__tests__/support/touch-command-surface-fake.ts';
const testCreateCommandSurface = createTouchCommandSurface();
import type {
  PlatformProviderRequestContext,
  RequestPlatformProviderScope,
  RequestPlatformProviders,
} from '@agent-device/contracts/platform-providers';

vi.mock('@agent-device/platform-apple/runner/operations', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/runner/operations')>();
  return { ...actual, prewarmIosRunnerSession: vi.fn() };
});

vi.mock('@agent-device/platform-apple/app-resolution', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/app-resolution')>();
  return {
    ...actual,
    resolveIosApp: vi.fn(async () => 'com.example.app'),
    resolveIosSimulatorDeepLinkBundleId: vi.fn(async () => undefined),
  };
});

import {
  IOS_SIMULATOR,
  mkdtempForTestSync,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  createLifecycleDeviceRuntimeGatewaySpies,
  createRequestHandler,
  gestureRuntimeSpies,
  lifecycleDeviceRuntimeGateway,
  systemRuntimeSpies,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
// Readiness is package-owned; hold the open at the fixture's platform-neutral readiness gate.
import { awaitFixtureReadiness } from '../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import { parseDaemonPolicy } from '@agent-device/daemon-contracts/daemon-policy-file';
import {
  abandonDeviceClaim,
  acquireDeviceClaim,
  inspectDeviceClaims,
} from '@agent-device/daemon-contracts/device-claims';
import { platformResourceCleanupFixture } from '../../__tests__/support/platform-resource-cleanup-fixture.ts';
import { readResponseWarnings } from '@agent-device/kernel/success-text';
import { toReplayTestAttemptOutcome } from '@agent-device/replay-port/session-test-outcome';

const mockResolveTargetDevice = vi.mocked(getResolveTargetDeviceMock());
const mockAwaitFixtureReadiness = vi.mocked(awaitFixtureReadiness);

beforeEach(() => {
  gestureRuntimeSpies.scrollDirection.mockClear();
  systemRuntimeSpies.appSwitcher.mockClear();
  legacyDispatchCapture.mockReset();
  legacyDispatchCapture.mockResolvedValue({});
  mockResolveTargetDevice.mockReset();
  mockResolveTargetDevice.mockResolvedValue(IOS_SIMULATOR);
  mockAwaitFixtureReadiness.mockReset();
  mockAwaitFixtureReadiness.mockResolvedValue(undefined);
});

test.each([false, true])(
  'same-session replay close preserves denied-stop warnings (later failure: %s)',
  async (laterFailure) => {
    const root = mkdtempForTestSync('agent-device-replay-close-policy-');
    const replayPath = path.join(root, 'close.ad');
    fs.writeFileSync(replayPath, laterFailure ? 'close\napp-switcher\n' : 'close\n');
    const sessionStore = makeSessionStore('agent-device-replay-close-policy-');
    const host = createTestHostEnvironment({
      env: { ...process.env, AGENT_DEVICE_CLAIMS_DIR: path.join(root, 'claims') },
    });
    const session = makeIosSession('default', {
      bootOwnership: 'proved',
      appBundleId: 'com.example.app',
    });
    const claim = await acquireDeviceClaim({
      env: host.env,
      device: session.device,
      session: 'default',
      workspace: host.cwd,
      stateDir: sessionStore.resolveDaemonStateDir(),
      reconcileOrphanedDeviceClaim: async () => ({ status: 'reconciled' as const }),
    });
    if (claim.status !== 'acquired') throw new Error('Expected an owned device claim');
    session.deviceClaim = claim.ownership;
    sessionStore.publish('default', session);
    const cleanup = platformResourceCleanupFixture();
    const handler = createRequestHandler({
      host,
      createCommandSurface: testCreateCommandSurface,
      logPath: path.join(root, 'daemon.log'),
      token: 'test-token',
      sessionStore,
      leaseRegistry: new LeaseRegistry(),
      deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
      deviceInventoryGateways: createTestDeviceInventoryGateways(),
      platformResourceCleanup: cleanup,
      daemonPolicy: parseDaemonPolicy(
        { version: 1, capabilities: { deny: ['device-shutdown'] } },
        path.join(root, 'policy.json'),
      ),
      trackDownloadableArtifact: () => 'artifact-id',
    });
    const response = await handler({
      token: 'test-token',
      session: 'default',
      command: 'replay',
      positionals: [replayPath],
      meta: { cwd: root, requestId: 'replay-close-policy', sessionExplicit: true },
    });
    expect(response.ok).toBe(!laterFailure);
    const warnings = readResponseWarnings(response.ok ? response.data : response.error.details);
    expect(warnings).toEqual([
      "This session's open booted this device and close would stop it, but this daemon's policy denies device-shutdown. The device is still running.",
    ]);
    expect(toReplayTestAttemptOutcome(response).warnings).toEqual(warnings);
    expect(cleanup.retainExecutionHostAfterClose).toHaveBeenCalledWith(
      expect.objectContaining({ shutdownRequested: false }),
    );
    expect(sessionStore.listRefs()).toHaveLength(0);
  },
);

test('replay runs active-session actions inside the parent request provider scope', async () => {
  const root = mkdtempForTestSync('agent-device-replay-scope-');
  const replayPath = path.join(root, 'flow.ad');
  fs.writeFileSync(replayPath, 'app-switcher\nscroll down\n');
  const sessionStore = makeSessionStore('agent-device-replay-scope-');
  sessionStore.publish('default', makeIosSession('default', { appBundleId: 'com.example.app' }));
  const providerScopes = requestPlatformProvidersFake();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    requestPlatformProviders: providerScopes.providers,
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'default',
    command: 'replay',
    positionals: [replayPath],
    meta: { cwd: root, requestId: 'replay-scope-1', sessionExplicit: true },
  });

  expect(response).toMatchObject({ ok: true });
  // Both actions now reach bound operations — `app-switcher` through R56, `scroll down` through
  // R53 — so the flow drives the runtime gateway twice and the legacy dispatcher not at all.
  expect(legacyDispatchCapture).not.toHaveBeenCalled();
  expect(systemRuntimeSpies.appSwitcher).toHaveBeenCalledTimes(1);
  expect(gestureRuntimeSpies.scrollDirection).toHaveBeenCalledTimes(1);
  expect(providerScopes.contexts).toHaveLength(1);
  expect(providerScopes.contexts[0]).toMatchObject({
    requestId: 'replay-scope-1',
    session: { name: 'default', device: { platform: 'apple' } },
  });
});

test('replay routes session-changing actions through the full request path', async () => {
  const root = mkdtempForTestSync('agent-device-replay-full-route-');
  const replayPath = path.join(root, 'flow.ad');
  fs.writeFileSync(replayPath, 'runtime set --platform ios --metro-host localhost\napp-switcher\n');
  const sessionStore = makeSessionStore('agent-device-replay-full-route-');
  sessionStore.publish('default', makeIosSession('default', { appBundleId: 'com.example.app' }));
  const providerScopes = requestPlatformProvidersFake();

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    requestPlatformProviders: providerScopes.providers,
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'default',
    command: 'replay',
    positionals: [replayPath],
    meta: { cwd: root, requestId: 'replay-scope-2', sessionExplicit: true },
  });

  expect(response).toMatchObject({ ok: true });
  // `app-switcher` reaches its bound operation since R56; `runtime set` mutates session state and
  // never dispatched, so the legacy dispatcher sees neither action.
  expect(legacyDispatchCapture).not.toHaveBeenCalled();
  expect(systemRuntimeSpies.appSwitcher).toHaveBeenCalledTimes(1);
  expect(providerScopes.contexts).toHaveLength(2);
  expect(providerScopes.contexts.every((context) => context.session?.name === 'default')).toBe(
    true,
  );
});

test('session list includes a cwd-scoped session opened by replay', async () => {
  const root = mkdtempForTestSync('agent-device-replay-open-scope-');
  const replayPath = path.join(root, 'flow.ad');
  fs.writeFileSync(replayPath, 'open "com.example.app"\n');
  const sessionStore = makeSessionStore('agent-device-replay-open-scope-');

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const replayResponse = await handler({
    token: 'test-token',
    session: 'default',
    command: 'replay',
    positionals: [replayPath],
    flags: { platform: 'ios' },
    meta: { cwd: root, requestId: 'replay-open-scope', deviceKey: 'test:sim-1' },
  });
  expect(replayResponse).toMatchObject({ ok: true });
  const listResponse = await handler({
    token: 'test-token',
    session: 'default',
    command: 'session_list',
    positionals: [],
    meta: { cwd: root, requestId: 'session-list-scope' },
  });

  expect(listResponse).toMatchObject({
    ok: true,
    data: {
      sessions: [
        expect.objectContaining({
          // A platform-selecting request addresses that platform's own implicit session (#2580).
          name: expect.stringMatching(/^cwd:[a-f0-9]+:ios$/),
        }),
      ],
    },
  });
});

test('fresh replay retains a dynamically selected device through finalization', async () => {
  const root = mkdtempForTestSync('agent-device-replay-device-lock-');
  const replayPath = path.join(root, 'flow.ad');
  fs.writeFileSync(
    replayPath,
    'runtime set --platform ios --metro-host localhost\nopen "demo://checkout"\n',
  );
  const sessionStore = makeSessionStore('agent-device-replay-device-lock-');
  const leaseRegistry = new LeaseRegistry();
  let releaseReadiness: () => void = () => {};
  const readinessReleased = new Promise<void>((resolve) => {
    releaseReadiness = resolve;
  });
  let markReadinessEntered: () => void = () => {};
  const readinessEntered = new Promise<void>((resolve) => {
    markReadinessEntered = resolve;
  });
  mockAwaitFixtureReadiness.mockImplementation(async () => {
    markReadinessEntered();
    await readinessReleased;
  });

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry,
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const replayResponse = handler({
    token: 'test-token',
    session: 'default',
    command: 'replay',
    positionals: [replayPath],
    flags: { platform: 'ios' },
    meta: { cwd: root, requestId: 'replay-device-lock', deviceKey: 'test:sim-1' },
  });
  await readinessEntered;

  sessionStore.publish('external', makeIosSession('external'));
  let externalRequestSettled = false;
  const externalResponse = handler({
    token: 'test-token',
    session: 'external',
    command: 'home',
    positionals: [],
    meta: {
      cwd: root,
      requestId: 'external-device-command',
      sessionExplicit: true,
    },
  }).finally(() => {
    externalRequestSettled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(externalRequestSettled).toBe(false);

  releaseReadiness();
  await expect(replayResponse).resolves.toMatchObject({ ok: true });
  await externalResponse;
  expect(externalRequestSettled).toBe(true);
});

test('a replayed close waits for the device before it releases an abandoned claim', async () => {
  const root = mkdtempForTestSync('agent-device-replay-close-lock-');
  const replayPath = path.join(root, 'flow.ad');
  fs.writeFileSync(replayPath, 'close\n');
  const sessionStore = makeSessionStore('agent-device-replay-close-lock-');
  const host = createTestHostEnvironment({
    env: { ...process.env, AGENT_DEVICE_CLAIMS_DIR: path.join(root, 'claims') },
  });
  const claim = await acquireDeviceClaim({
    env: host.env,
    device: IOS_SIMULATOR,
    session: 'default',
    workspace: root,
    stateDir: sessionStore.resolveDaemonStateDir(),
    unleasedLocal: true,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'reconciled' as const }),
  });
  if (claim.status !== 'acquired') throw new Error('Expected an owned device claim');
  await abandonDeviceClaim(claim.ownership, host.env);
  sessionStore.publish('external', makeIosSession('external'));
  let releaseDevice: () => void = () => {};
  const deviceReleased = new Promise<void>((resolve) => {
    releaseDevice = resolve;
  });
  let markDeviceBusy: () => void = () => {};
  const deviceBusy = new Promise<void>((resolve) => {
    markDeviceBusy = resolve;
  });
  systemRuntimeSpies.appSwitcher.mockImplementationOnce(async () => {
    markDeviceBusy();
    await deviceReleased;
  });
  const handler = createRequestHandler({
    host,
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(root, 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const external = handler({
    token: 'test-token',
    session: 'external',
    command: 'app-switcher',
    positionals: [],
    meta: { cwd: root, requestId: 'external-busy', sessionExplicit: true },
  });
  await deviceBusy;
  const replay = handler({
    token: 'test-token',
    session: 'default',
    command: 'replay',
    positionals: [replayPath],
    meta: { cwd: root, requestId: 'replay-close-lock', sessionExplicit: true },
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  expect(inspectDeviceClaims({}, host.env)).toHaveLength(1);

  releaseDevice();
  await external;
  await expect(replay).resolves.toMatchObject({ ok: true });
  expect(inspectDeviceClaims({}, host.env)).toEqual([]);
});

test('test runs a one-case suite whose script leaves a session open, passes, and closes the session', async () => {
  const root = mkdtempForTestSync('agent-device-replay-test-leak-');
  const scriptPath = path.join(root, '01-case.ad');
  fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\n');
  const sessionStore = makeSessionStore('agent-device-replay-test-leak-');

  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });

  const response = await handler({
    token: 'test-token',
    session: 'default',
    command: 'test',
    positionals: [root],
    flags: { platform: 'ios' },
    meta: { cwd: root, requestId: 'suite-unclosed-session' },
  });

  expect(response).toMatchObject({
    ok: true,
    data: expect.objectContaining({
      passed: 1,
      failed: 0,
    }),
  });
  expect(sessionStore.listRefs()).toHaveLength(0);
});

// #5129: a leased parent opened through the real production router. The parent admits a lease and
// acquires the device claim; a `test` suite's attempt borrows that claim and inherits the lease via
// the router's lease hand-down. These fixtures drive production dispatch, not a handler fallback.
function leasedParentRouter(
  prefix: string,
  leaseLifecycleProvider?: Parameters<typeof createRequestHandler>[0]['leaseLifecycleProvider'],
  platformResourceCleanup: ReturnType<
    typeof platformResourceCleanupFixture
  > = platformResourceCleanupFixture(),
  retainOnClose = false,
) {
  const root = mkdtempForTestSync(prefix);
  const sessionStore = makeSessionStore(prefix);
  const leaseRegistry = new LeaseRegistry();
  const host = createTestHostEnvironment({
    env: { ...process.env, AGENT_DEVICE_CLAIMS_DIR: path.join(root, 'claims') },
  });
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    clientId: 'client-a',
    ...(retainOnClose ? { retainOnClose } : {}),
  });
  // The spy gateway is equivalent to the shared lifecycle gateway; it only lets a test observe
  // fact-inspection calls through the router seam (the bounded-install attempt below).
  const runtime = createLifecycleDeviceRuntimeGatewaySpies();
  const handler = createRequestHandler({
    host,
    createCommandSurface: testCreateCommandSurface,
    logPath: path.join(root, 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry,
    deviceRuntimeGateway: runtime.gateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    platformResourceCleanup,
    trackDownloadableArtifact: () => 'artifact-id',
    ...(leaseLifecycleProvider === undefined ? {} : { leaseLifecycleProvider }),
  });
  const leaseScope = {
    tenantId: 'tenant-a',
    runId: 'run-1',
    clientId: 'client-a',
    leaseId: lease.leaseId,
  };
  type RouterRequest = Omit<Parameters<typeof handler>[0], 'token' | 'session'>;
  const send = (request: RouterRequest) =>
    handler({ ...request, token: 'test-token', session: 'default' });
  const openParent = async (requestId: string) => {
    expect(
      (
        await send({
          command: 'open',
          positionals: ['com.example.app'],
          flags: { platform: 'ios' },
          meta: { cwd: root, requestId, ...leaseScope },
        })
      ).ok,
    ).toBe(true);
    const parentRef = sessionStore.listRefs()[0];
    expect(sessionStore.resolveCurrent(parentRef!)?.lease?.leaseId).toBe(lease.leaseId);
    expect(sessionStore.resolveCurrent(parentRef!)?.deviceClaim).toBeDefined();
    expect(leaseRegistry.listActiveLeases()).toHaveLength(1);
    return parentRef!;
  };
  return {
    root,
    sessionStore,
    leaseRegistry,
    lease,
    handler,
    leaseScope,
    send,
    openParent,
    inspectFacts: runtime.inspectFacts,
    bind: runtime.bind,
  };
}

/** Sends an ordinary (unbounded) close against the routed session and requires it admitted. */
async function sendCloseOk(
  world: {
    root: string;
    leaseScope: Record<string, unknown>;
    send: ReturnType<typeof leasedParentRouter>['send'];
  },
  requestId: string,
): Promise<void> {
  expect(
    (
      await world.send({
        command: 'close',
        positionals: [],
        flags: {},
        meta: { cwd: world.root, requestId, ...world.leaseScope },
      })
    ).ok,
  ).toBe(true);
}

/** Captures the retainRunner argument each close's finalizeApplicationClose actually receives. */
function spyRetainRunners(world: ReturnType<typeof leasedParentRouter>): boolean[] {
  const retainRunners: boolean[] = [];
  const baseBind = world.bind.getMockImplementation();
  expect(baseBind).toBeDefined();
  world.bind.mockImplementation(async (bindParams) => {
    const binding = await baseBind!(bindParams);
    const baseFinalize = binding.operations.finalizeApplicationClose;
    return {
      ...binding,
      operations: {
        ...binding.operations,
        finalizeApplicationClose: async (input) => {
          retainRunners.push(input.retainRunner === true);
          return baseFinalize === undefined ? undefined : await baseFinalize(input);
        },
      },
    };
  });
  return retainRunners;
}

/** Captures the device and app positionals each bound closeApplication actually dispatches. */
function spyPlatformAppCloses(
  world: ReturnType<typeof leasedParentRouter>,
): { deviceId: string; positionals: string[] }[] {
  const closes: { deviceId: string; positionals: string[] }[] = [];
  const baseBind = world.bind.getMockImplementation();
  expect(baseBind).toBeDefined();
  world.bind.mockImplementation(async (bindParams) => {
    const binding = await baseBind!(bindParams);
    const baseClose = binding.operations.closeApplication;
    return {
      ...binding,
      operations: {
        ...binding.operations,
        closeApplication: async (input) => {
          closes.push({ deviceId: binding.device.id, positionals: [...input.positionals] });
          if (baseClose !== undefined) await baseClose(input);
        },
      },
    };
  });
  return closes;
}

// #5129: a script-issued `close` inside the attempt is the same inherited-lease release, reached by
// a nested attempt dispatch rather than the suite cleanup. The `.ad` opens then closes its own
// session under a real request deadline, so the close runs as a bounded composite request; the
// lease is still the verified parent's, so the close withholds its release and the bounded
// disposal check must agree.
test('a leased parent keeps its lease when a test attempt closes its own session (#5129)', async () => {
  const providerRelease = vi.fn(async () => ({ release: 'confirmed' as const }));
  const cleanup = platformResourceCleanupFixture({
    // Production-equivalent retention (src/platform-runtime-resource-cleanup.ts): an iOS
    // simulator host is retained unless the lease ends or shutdown was requested.
    retainExecutionHostAfterClose: ({ leaseWillEnd, shutdownRequested }) =>
      !leaseWillEnd && !shutdownRequested,
  });
  const world = leasedParentRouter(
    'agent-device-replay-leased-parent-self-close-',
    { release: providerRelease },
    cleanup,
  );
  const retainRunners = spyRetainRunners(world);
  const scriptPath = path.join(world.root, 'open-and-close.ad');
  fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\nclose\n');
  const parentRef = await world.openParent('parent-open');

  const response = await withRequestDeadline('suite-leased-parent-self-close', 60_000, () =>
    world.send({
      command: 'test',
      positionals: [scriptPath],
      flags: { platform: 'ios' },
      meta: { cwd: world.root, requestId: 'suite-leased-parent-self-close', ...world.leaseScope },
    }),
  );
  expect(response).toMatchObject({
    ok: true,
    data: expect.objectContaining({ passed: 1, failed: 0 }),
  });
  // The attempt closed itself; the verified parent retains the lease, so no provider release ran
  // and the parent and its lease survive the script-issued close.
  expect(providerRelease).not.toHaveBeenCalled();
  expect(world.sessionStore.listRefs().map((ref) => ref.address)).toEqual([parentRef.address]);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
  // The child's finalization retained the runner for the parent — the actual
  // finalizeApplicationClose received retainRunner true on the parent's own device — and the
  // child registered no sessionless host, so the parent's lease-end confirmation is unblocked.
  expect(cleanup.retainExecutionHostAfterClose.mock.results[0]?.value).toBe(true);
  expect(retainRunners).toEqual([true]);
  expect(world.sessionStore.listRetainedExecutionHosts(world.lease.leaseId)).toHaveLength(0);
  // The parent's own close ends the lease through the provider, exactly once; the lease end
  // confirms with zero retained hosts, and an overlapping lease allocates afterwards.
  await sendCloseOk(world, 'parent-close-self-close');
  expect(providerRelease).toHaveBeenCalledTimes(1);
  expect(world.sessionStore.listRefs()).toHaveLength(0);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(0);
  expect(world.sessionStore.listRetainedExecutionHosts(world.lease.leaseId)).toHaveLength(0);
  expect(world.leaseRegistry.isLeaseEndPending(world.lease.leaseId)).toBe(false);
  expect(() =>
    world.leaseRegistry.allocateLease({
      tenantId: 'tenant-a',
      runId: 'run-1',
      clientId: 'client-a',
    }),
  ).not.toThrow();
});

// #5774: the attempt's script-issued close borrows the parent's device but not app ownership: the
// parent's record still names the app the attempt activated, so the attempt's targeted platform
// close withholds that app and the parent keeps reading it without a relaunch. The parent's own
// close remains the dispatch that ends the app it names.
test('a leased parent keeps its named app when a test attempt closes its own session (#5774)', async () => {
  const world = leasedParentRouter('agent-device-replay-leased-parent-app-hold-');
  const appCloses = spyPlatformAppCloses(world);
  const scriptPath = path.join(world.root, 'open-and-close.ad');
  fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\nclose\n');
  const parentRef = await world.openParent('parent-open');

  const response = await withRequestDeadline('suite-app-hold-self-close', 60_000, () =>
    world.send({
      command: 'test',
      positionals: [scriptPath],
      flags: { platform: 'ios' },
      meta: { cwd: world.root, requestId: 'suite-app-hold-self-close', ...world.leaseScope },
    }),
  );
  expect(response).toMatchObject({
    ok: true,
    data: expect.objectContaining({ passed: 1, failed: 0 }),
  });
  // The attempt's close left the app the parent still names running: no platform close reached it.
  expect(appCloses).toEqual([]);
  // The parent and its lease survive the attempt close, and the attempt session is gone.
  expect(world.sessionStore.listRefs().map((ref) => ref.address)).toEqual([parentRef.address]);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
  // The parent's own close is the dispatch that ends the app the parent names.
  await sendCloseOk(world, 'parent-close-app-hold');
  expect(appCloses).toEqual([{ deviceId: IOS_SIMULATOR.id, positionals: ['com.example.app'] }]);
});

// #5774: the hold resolves at the platform target selection, against the record the teardown
// re-reads. A parent that renames its app during the cleanup close's teardown loses the hold:
// the close ends the app the attempt activated, because the parent no longer names it.
test('a parent that renames its app during the attempt close cleanup ends the app (#5774)', async () => {
  const holder: { sessionStore?: ReturnType<typeof leasedParentRouter>['sessionStore'] } = {};
  const cleanup = platformResourceCleanupFixture({
    retainExecutionHostAfterClose: () => {
      const store = holder.sessionStore;
      const parent = store?.listRefs().find((ref) => !ref.address.includes(':test:'));
      if (store !== undefined && parent !== undefined) {
        store.update(parent, { appBundleId: 'com.example.renamed' });
      }
      return true;
    },
  });
  const world = leasedParentRouter('agent-device-replay-rename-during-close-', undefined, cleanup);
  holder.sessionStore = world.sessionStore;
  const appCloses = spyPlatformAppCloses(world);
  const scriptPath = path.join(world.root, 'open-only.ad');
  fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\n');
  await world.openParent('parent-open');

  const response = await withRequestDeadline('suite-rename-during-close', 60_000, () =>
    world.send({
      command: 'test',
      positionals: [scriptPath],
      flags: { platform: 'ios' },
      meta: { cwd: world.root, requestId: 'suite-rename-during-close', ...world.leaseScope },
    }),
  );
  expect(response).toMatchObject({
    ok: true,
    data: expect.objectContaining({ passed: 1, failed: 0 }),
  });
  // The rename during the cleanup close's teardown beat the target selection: the hold found no
  // parent naming the app, and the close ended it.
  expect(appCloses).toEqual([{ deviceId: IOS_SIMULATOR.id, positionals: ['com.example.app'] }]);
});

// #5129: `shutdown` is not among the flags a suite merges into its step dispatches
// (INHERITED_PARENT_FLAG_KEYS), and a script's `close` line reads no flags, so an attempt's
// close can never carry an explicit shutdown while the verified parent retains the lease —
// the shape the retention bypass must never blanket-bypass. This pins that boundary: even a
// suite that asks for shutdown dispatches a retained close that runs, releases nothing through
// the provider, and leaves the parent and its lease intact. The bounded preflight refuses a
// retained close that does request the provider's shutdown effect, so a future change to flag
// inheritance turns this into a refusal instead of a silent skip.
test('a suite-level shutdown flag never reaches the attempt retained close (#5129)', async () => {
  const providerRelease = vi.fn(async () => ({ release: 'confirmed' as const }));
  const cleanup = platformResourceCleanupFixture();
  const world = leasedParentRouter(
    'agent-device-replay-suite-shutdown-',
    { release: providerRelease },
    cleanup,
  );
  const scriptPath = path.join(world.root, 'open-and-close.ad');
  fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\nclose\n');
  const parentRef = await world.openParent('parent-open');

  const response = await withRequestDeadline('suite-shutdown-flag', 60_000, () =>
    world.send({
      command: 'test',
      positionals: [scriptPath],
      flags: { platform: 'ios', shutdown: true },
      meta: { cwd: world.root, requestId: 'suite-shutdown-flag', ...world.leaseScope },
    }),
  );
  expect(response).toMatchObject({
    ok: true,
    data: expect.objectContaining({ passed: 1, failed: 0 }),
  });
  expect(providerRelease).not.toHaveBeenCalled();
  expect(world.sessionStore.listRefs().map((ref) => ref.address)).toEqual([parentRef.address]);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
  await sendCloseOk(world, 'parent-close-suite-shutdown');
  expect(providerRelease).toHaveBeenCalledTimes(1);
  // The attempt's cleanup asked to retain the execution host: the inherited lease does not end
  // (the verified parent holds it) and no shutdown was requested. The ordinary parent close ends
  // its own lease.
  expect(cleanup.retainExecutionHostAfterClose.mock.calls.map(([call]) => call)).toEqual([
    expect.objectContaining({ leaseWillEnd: false, shutdownRequested: false }),
    expect.objectContaining({ leaseWillEnd: true }),
  ]);
});

// #5129: a shard can move an attempt to a different simulator under the parent's lease. The
// verified same-lease parent keeps the lease alive on any device, but retention is vetoed on a
// device the parent does not hold: the moved attempt's finalizeApplicationClose receives
// retainRunner false even when the policy would retain, and no sessionless host is registered.
test.each([false, true])(
  'an attempt on a different simulator finalizes its runner (retainOnClose: %s) (#5129)',
  async (retainOnClose) => {
    const providerRelease = vi.fn(async () => ({ release: 'confirmed' as const }));
    const cleanup = platformResourceCleanupFixture({
      retainExecutionHostAfterClose: ({ leaseWillEnd, shutdownRequested }) =>
        !leaseWillEnd && !shutdownRequested,
    });
    const world = leasedParentRouter(
      'agent-device-replay-shard-device-',
      { release: providerRelease },
      cleanup,
      retainOnClose,
    );
    const retainRunners = spyRetainRunners(world);
    const parentRef = await world.openParent('parent-open');
    // The shard override moves the attempt to a second simulator under the same lease.
    mockResolveTargetDevice.mockResolvedValue({ ...IOS_SIMULATOR, id: 'sim-2', name: 'iPhone 16' });
    const scriptPath = path.join(world.root, 'shard-open-and-close.ad');
    fs.writeFileSync(scriptPath, 'context platform=ios\nopen "com.example.app"\nclose\n');

    const response = await withRequestDeadline('suite-shard-device', 60_000, () =>
      world.send({
        command: 'test',
        positionals: [scriptPath],
        flags: { platform: 'ios' },
        meta: { cwd: world.root, requestId: 'suite-shard-device', ...world.leaseScope },
      }),
    );
    expect(response).toMatchObject({
      ok: true,
      data: expect.objectContaining({ passed: 1, failed: 0 }),
    });
    // The lease truthfully survives the attempt's close (the verified same-lease parent withholds
    // the release), the policy would retain, and the device veto still finalizes the second
    // simulator's runner: no orphan and no sessionless host.
    expect(cleanup.retainExecutionHostAfterClose.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ leaseWillEnd: false, shutdownRequested: false }),
    );
    expect(cleanup.retainExecutionHostAfterClose.mock.results[0]?.value).toBe(true);
    expect(retainRunners).toEqual([false]);
    expect(world.sessionStore.listRetainedExecutionHosts(world.lease.leaseId)).toHaveLength(0);
    expect(providerRelease).not.toHaveBeenCalled();
    expect(world.sessionStore.listRefs().map((ref) => ref.address)).toEqual([parentRef.address]);
    expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
    await sendCloseOk(world, 'parent-close-shard-device');
    if (retainOnClose) {
      // The retained lease is not released; the parent's own close registers the ordinary
      // retained host and keeps the runner it was granted.
      expect(providerRelease).not.toHaveBeenCalled();
      expect(retainRunners).toEqual([false, true]);
      expect(world.sessionStore.listRetainedExecutionHosts(world.lease.leaseId)).toHaveLength(1);
      expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
    } else {
      // Only the parent's own close releases and settles the lease.
      expect(providerRelease).toHaveBeenCalledTimes(1);
      expect(world.leaseRegistry.isLeaseEndPending(world.lease.leaseId)).toBe(false);
      expect(world.leaseRegistry.listActiveLeases()).toHaveLength(0);
      expect(world.sessionStore.listRetainedExecutionHosts(world.lease.leaseId)).toHaveLength(0);
    }
  },
);

// #5129: the same leased-parent guarantee holds when the attempt is a Maestro flow.
test('a leased parent keeps its lease when a Maestro attempt that borrowed it is cleaned up (#5129)', async () => {
  const world = leasedParentRouter('agent-device-replay-leased-parent-maestro-');
  const scriptPath = path.join(world.root, 'first-launch.yaml');
  fs.writeFileSync(scriptPath, ['appId: com.example.app', '---', '- launchApp', ''].join('\n'));
  const parentRef = await world.openParent('parent-open');

  const response = await world.send({
    command: 'test',
    positionals: [scriptPath],
    flags: { platform: 'ios', replayBackend: 'maestro' },
    meta: { cwd: world.root, requestId: 'suite-leased-parent-maestro', ...world.leaseScope },
  });
  expect(response).toMatchObject({
    ok: true,
    data: expect.objectContaining({ passed: 1, failed: 0 }),
  });
  expect(world.sessionStore.listRefs().map((ref) => ref.address)).toEqual([parentRef.address]);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
  expect(
    (
      await world.send({
        command: 'close',
        positionals: [],
        flags: {},
        meta: { cwd: world.root, requestId: 'parent-close-maestro', ...world.leaseScope },
      })
    ).ok,
  ).toBe(true);
  expect(world.sessionStore.listRefs()).toHaveLength(0);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(0);
});

// #5129: a test attempt under a live parent runs a bounded install step. The production server
// gives every timed request an execution deadline and a suite's step dispatches inherit the suite
// request's meta, so the attempt's install is a bounded composite request. Its bounded preflight
// inspects the device under the verified parent's claim coverage, so the install passes claim
// admission and reaches the runtime fact layer instead of being refused by the parent's live claim.
// The lifecycle fixture advertises no install capability, so the typed downstream sentinel is the
// capability refusal — a claim conflict (DEVICE_CLAIM_LIVE_OWNER) instead means coverage did not apply.
test('a test attempt under a live parent reaches the bounded install handler (#5129)', async () => {
  const world = leasedParentRouter('agent-device-replay-bounded-install-');
  const parentRef = await world.openParent('parent-open');
  const appPath = path.join(world.root, 'app.ipa');
  fs.writeFileSync(appPath, 'test artifact');
  const scriptPath = path.join(world.root, 'install.ad');
  fs.writeFileSync(scriptPath, `context platform=ios\ninstall com.example.app ${appPath}\n`);
  const factsCallsAtSuiteStart = world.inspectFacts.mock.calls.length;

  const response = await withRequestDeadline('suite-bounded-install', 60_000, () =>
    world.send({
      command: 'test',
      positionals: [scriptPath],
      flags: { platform: 'ios' },
      meta: { cwd: world.root, requestId: 'suite-bounded-install', ...world.leaseScope },
    }),
  );
  expect(response?.ok, JSON.stringify(response)).toBe(true);
  // The attempt's install ran device fact inspection through the router after the parent's open.
  expect(world.inspectFacts.mock.calls.length).toBeGreaterThan(factsCallsAtSuiteStart);
  // The install's typed failure is the fixture's missing install capability, which the command
  // surface reports only after claim admission passed under the parent's coverage.
  const failures =
    response?.ok === true
      ? (
          response.data as {
            failures?: readonly { error?: { details?: { reason?: string } } }[];
          }
        ).failures
      : undefined;
  expect(failures?.[0]?.error?.details?.reason).toBe('owner-capability-missing');
  // The parent and its lease survive the attempt; the parent ends the lease on its own close.
  expect(world.sessionStore.listRefs().map((ref) => ref.address)).toEqual([parentRef.address]);
  expect(world.leaseRegistry.listActiveLeases()).toHaveLength(1);
});

// #5129: a claimless flow never infers a borrow. A snapshot-published parent and attempt hold no
// claim; the attempt's open is an ordinary claimless reopen, not a lost borrow, because only the
// borrowed-open decision makes an attempt a borrower. The records stand in for what the snapshot
// publishes: sessions without claims or opens.
test('a claimless attempt session opens without inferring a lost borrow (#5129)', async () => {
  const world = leasedParentRouter('agent-device-replay-claimless-attempt-');
  world.sessionStore.publish('claimless-parent', makeIosSession('claimless-parent'));
  const parentRef = world.sessionStore.lookup('claimless-parent')!;
  expect(parentRef).toBeDefined();
  world.sessionStore.publish('claimless-attempt', makeIosSession('claimless-attempt'));

  const response = await world.handler({
    token: 'test-token',
    session: 'claimless-attempt',
    command: 'open',
    positionals: ['com.example.app'],
    flags: { platform: 'ios' },
    meta: { cwd: world.root, requestId: 'claimless-attempt-open' },
    internal: { testAttemptParent: parentRef },
  });
  expect(response.ok, JSON.stringify(response)).toBe(true);
  // The claimless open stays claimless: neither session recorded a claim.
  const attemptRef = world.sessionStore.lookup('claimless-attempt')!;
  expect(world.sessionStore.resolveCurrent(attemptRef)?.deviceClaim).toBeUndefined();
  expect(world.sessionStore.resolveCurrent(parentRef)?.deviceClaim).toBeUndefined();
});

function requestPlatformProvidersFake(): {
  providers: RequestPlatformProviders;
  contexts: PlatformProviderRequestContext[];
} {
  const contexts: PlatformProviderRequestContext[] = [];
  return {
    contexts,
    providers: {
      hasConfiguredResolvers: true,
      async run(context, task) {
        contexts.push(context);
        return await task({} satisfies RequestPlatformProviderScope);
      },
    },
  };
}
