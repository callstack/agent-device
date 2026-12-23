import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { clearRequestCanceled, registerRequestAbort } from '@agent-device/host-kit/request';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  DebugCrashesResult,
  PullDebugCrashesRuntimeInput,
} from '@agent-device/contracts/observability';
import {
  PLATFORM_RUNTIME_REASONS,
  type RuntimeOperationFact,
  localRuntimeOwner,
  narrowDeviceBinding,
  unavailableFact,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import {
  createTestHostEnvironment,
  createUnavailableRuntimeFactsForTest,
  mkdtempForTest,
} from '@agent-device/test-kit';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { withLocalSocket } from '../../../../core/daemon-policy.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../../core/request-runtime-binding.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';
import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import {
  makeSession,
  makeSessionStore,
  noopInvoke,
} from '../../../../__tests__/support/handlers/session-test-harness.ts';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';

const physicalIosDevice: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'PHYS-UDID-1',
  name: 'iPhone',
  kind: 'device',
  booted: true,
};

const simulatorIosDevice: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'SIM-UDID-1',
  name: 'iPhone 16',
  kind: 'simulator',
  booted: true,
};

function makeDebugCrashesRuntime(
  device: DeviceInfo,
  fact: RuntimeOperationFact,
  pullDebugCrashes?: (input: PullDebugCrashesRuntimeInput) => Promise<DebugCrashesResult>,
): { inspectFacts: InspectDeviceRuntimeFacts; bindDevice: BindDeviceRuntime } {
  const owner = localRuntimeOwner('apple');
  const baseFacts = createUnavailableRuntimeFactsForTest(device, owner);
  const facts = Object.freeze({
    ...baseFacts,
    operations: Object.freeze({ ...baseFacts.operations, pullDebugCrashes: fact }),
  });
  return {
    inspectFacts: async () => facts,
    bindDevice: async (_target, use) =>
      narrowDeviceBinding(
        {
          device,
          owner,
          facts,
          operations: (pullDebugCrashes
            ? { pullDebugCrashes }
            : {}) as Partial<PlatformRuntimeOperations>,
          [Symbol.asyncDispose]: async () => undefined,
        },
        use,
      ),
  };
}

test('debug_crashes runs against the active physical iOS session device', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('ios-device', physicalIosDevice);
  sessionStore.publish(session.name, session);
  const pullDebugCrashes = vi.fn(
    async (input: PullDebugCrashesRuntimeInput): Promise<DebugCrashesResult> => ({
      kind: 'debugCrashes',
      platform: 'apple',
      deviceId: physicalIosDevice.id,
      ...(input.outDir ? { outDir: input.outDir } : {}),
      matchedCount: 1,
      pulledCount: 0,
      reports: [
        {
          name: 'JetsamEvent-2026.ips',
          relativePath: 'Retired/JetsamEvent-2026.ips',
          category: 'jetsam',
          outcome: 'listed',
          modifiedAt: '2026-12-20T12:00:00Z',
        },
      ],
      message: 'Found 1 matching crash report',
    }),
  );
  const runtime = makeDebugCrashesRuntime(physicalIosDevice, { available: true }, pullDebugCrashes);

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'debug_crashes',
      positionals: [],
      flags: { match: 'JetsamEvent', limit: 5 },
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(response).toEqual({
    ok: true,
    data: expect.objectContaining({
      kind: 'debugCrashes',
      deviceId: 'PHYS-UDID-1',
      matchedCount: 1,
    }),
  });
  expect(pullDebugCrashes).toHaveBeenCalledWith({ match: 'JetsamEvent', limit: 5 });
});

test('debug_crashes refuses non-physical iOS targets with UNSUPPORTED_OPERATION', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('ios-sim', simulatorIosDevice);
  sessionStore.publish(session.name, session);
  const runtime = makeDebugCrashesRuntime(
    simulatorIosDevice,
    unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
      'debug crashes targets physical iOS devices.',
    ),
  );
  const services = daemonPlatformServicesFixture();

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: {
      ...services,
      appleSessionObservation: {
        ...services.appleSessionObservation,
        observeRunnerSession: async () => ({ alive: true, sessionId: 'sim-session' }),
      },
    },
    req: {
      token: 't',
      session: session.name,
      command: 'debug_crashes',
      positionals: [],
      flags: {},
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      hint: expect.stringContaining('physical iOS devices'),
    },
  });
});

test('debug_crashes stages remote clientArtifactPaths.outDir without flags.out or daemon-cwd localPath', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('ios-remote', physicalIosDevice);
  sessionStore.publish(session.name, session);
  const clientOutDir = String.raw`C:\reports`;
  const pullDebugCrashes = vi.fn(
    async (input: PullDebugCrashesRuntimeInput): Promise<DebugCrashesResult> => {
      const target = path.join(input.outDir!, 'Retired', 'JetsamEvent-2026.ips');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, '{"bug_type":"298"}\n', 'utf8');
      return {
        kind: 'debugCrashes',
        platform: 'apple',
        deviceId: physicalIosDevice.id,
        outDir: input.outDir,
        matchedCount: 3,
        pulledCount: 2,
        reports: [
          {
            name: 'JetsamEvent-2026.ips',
            relativePath: 'Retired/JetsamEvent-2026.ips',
            category: 'jetsam',
            outcome: 'pulled',
            localPath: target,
          },
          {
            name: 'Unpublished.ips',
            relativePath: 'Unpublished.ips',
            category: 'crash',
            outcome: 'pulled',
            localPath: path.join(input.outDir!, 'Unpublished.ips'),
          },
          {
            name: 'Gone.ips',
            relativePath: 'Gone.ips',
            category: 'crash',
            outcome: 'failed',
            reason: 'copy-failed',
          },
        ],
        message: `Pulled 2 of 3 crash reports -> ${input.outDir} (1 failed)`,
      };
    },
  );
  const runtime = makeDebugCrashesRuntime(physicalIosDevice, { available: true }, pullDebugCrashes);

  const deadlineAtMs = Date.now() + 60_000;
  registerRequestAbort('req-remote-crashes', undefined, { resultDeadlineMs: deadlineAtMs });
  onTestFinished(() => clearRequestCanceled('req-remote-crashes'));
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'debug_crashes',
      positionals: [],
      flags: {},
      meta: { clientArtifactPaths: { outDir: clientOutDir }, requestId: 'req-remote-crashes' },
      internal: { publicNetworkOnly: true },
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({
    ok: true,
    data: {
      pulledCount: 1,
      message: 'Pulled 1 of 3 crash reports (2 failed)',
      reports: [
        { relativePath: 'Retired/JetsamEvent-2026.ips', outcome: 'pulled' },
        { relativePath: 'Unpublished.ips', outcome: 'failed', reason: 'not-delivered' },
        { relativePath: 'Gone.ips', outcome: 'failed', reason: 'copy-failed' },
      ],
      artifacts: [
        {
          field: 'crashReport',
          artifactType: 'crash-report',
          fileName: 'Retired/JetsamEvent-2026.ips',
          artifactId: expect.any(String),
        },
      ],
    },
  });
  expect(pullDebugCrashes).toHaveBeenCalledWith(expect.objectContaining({ deadlineAtMs }));
  if (response?.ok && response.data) {
    expect('outDir' in response.data).toBe(false);
    const reports = response.data.reports as Array<Record<string, unknown>>;
    expect(reports.some((report) => 'localPath' in report)).toBe(false);
    const artifacts = response.data.artifacts as Array<Record<string, unknown>>;
    expect('localPath' in artifacts[0]!).toBe(false);
  }
});

test('direct remote HTTP debug_crashes requires an admitted session even without publicNetworkOnly', async () => {
  const sessionStore = makeSessionStore();
  const otherSession = makeSession('other-owner', { ...physicalIosDevice, id: 'PHYS-UDID-2' });
  sessionStore.publish(otherSession.name, otherSession);
  const pullDebugCrashes = vi.fn();
  const runtime = makeDebugCrashesRuntime(physicalIosDevice, { available: true }, pullDebugCrashes);

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'fresh-remote',
      command: 'debug_crashes',
      positionals: [],
      flags: { udid: 'PHYS-UDID-2', out: './crashes' },
    },
    sessionName: 'fresh-remote',
    logPath: path.join(sessionStore.resolveSessionDir('fresh-remote'), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'SESSION_NOT_FOUND' },
  });
  expect(pullDebugCrashes).not.toHaveBeenCalled();
});

test('direct remote HTTP debug_crashes refuses conflicting explicit selector against bound session', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('ios-remote-bound', physicalIosDevice);
  sessionStore.publish(session.name, session);
  const pullDebugCrashes = vi.fn();
  const runtime = makeDebugCrashesRuntime(physicalIosDevice, { available: true }, pullDebugCrashes);

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'debug_crashes',
      positionals: [],
      flags: { udid: 'PHYS-UDID-2' },
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS' },
  });
  expect(pullDebugCrashes).not.toHaveBeenCalled();
});

test('local Unix socket debug_crashes allows standalone explicit selector and local --out', async () => {
  const sessionStore = makeSessionStore();
  const localOutDir = await mkdtempForTest('agent-device-local-crashes-out-');
  const pullDebugCrashes = vi.fn(
    async (input: PullDebugCrashesRuntimeInput): Promise<DebugCrashesResult> => ({
      kind: 'debugCrashes',
      platform: 'apple',
      deviceId: physicalIosDevice.id,
      outDir: input.outDir,
      matchedCount: 0,
      pulledCount: 0,
      reports: [],
      message: `Pulled 0 crash reports -> ${input.outDir}`,
    }),
  );
  const runtime = makeDebugCrashesRuntime(physicalIosDevice, { available: true }, pullDebugCrashes);
  const services = daemonPlatformServicesFixture();

  const response = await withTestDeviceInventory({ local: async () => [physicalIosDevice] }, () =>
    withLocalSocket(() =>
      handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: services,
        req: {
          token: 't',
          session: 'standalone',
          command: 'debug_crashes',
          positionals: [],
          flags: { platform: 'ios', udid: physicalIosDevice.id, out: localOutDir },
        },
        sessionName: 'standalone',
        logPath: path.join(sessionStore.resolveSessionDir('standalone'), 'daemon.log'),
        sessionStore,
        inspectFacts: runtime.inspectFacts,
        bindDevice: runtime.bindDevice,
        invoke: noopInvoke,
      }),
    ),
  );

  expect(response?.ok).toBe(true);
  expect(pullDebugCrashes).toHaveBeenCalledWith({
    match: undefined,
    limit: undefined,
    outDir: localOutDir,
  });
});

test('debug_crashes refuses raw --out without clientArtifactPaths.outDir when host writes are unavailable', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('ios-scoped-socket', physicalIosDevice);
  sessionStore.publish(session.name, session);
  const pullDebugCrashes = vi.fn();
  const runtime = makeDebugCrashesRuntime(physicalIosDevice, { available: true }, pullDebugCrashes);

  const response = await withLocalSocket(() =>
    handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: session.name,
        command: 'debug_crashes',
        positionals: [],
        flags: { out: './crashes' },
        meta: { runId: 'run-123' },
      },
      sessionName: session.name,
      logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
      sessionStore,
      inspectFacts: runtime.inspectFacts,
      bindDevice: runtime.bindDevice,
      invoke: noopInvoke,
    }),
  );

  expect(response).toMatchObject({
    ok: false,
    error: {
      code: 'INVALID_ARGS',
      hint: expect.stringContaining('unscoped local Unix socket'),
    },
  });
  expect(pullDebugCrashes).not.toHaveBeenCalled();

  const rawHttpResponse = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'debug_crashes',
      positionals: [],
      flags: { out: './crashes' },
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(rawHttpResponse).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS' },
  });
  expect(pullDebugCrashes).not.toHaveBeenCalled();
});
