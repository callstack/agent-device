import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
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

test('debug_crashes stages remote --out files into downloadable daemon artifacts', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('ios-remote', physicalIosDevice);
  sessionStore.publish(session.name, session);
  const clientOutDir = await mkdtempForTest('agent-device-remote-crashes-out-');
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
        matchedCount: 1,
        pulledCount: 1,
        reports: [
          {
            name: 'JetsamEvent-2026.ips',
            relativePath: 'Retired/JetsamEvent-2026.ips',
            category: 'jetsam',
            localPath: target,
          },
        ],
        message: `Pulled 1 crash report -> ${input.outDir}`,
      };
    },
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
      flags: { out: '/tmp/agent-device-debug-crashes-placeholder' },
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
      outDir: clientOutDir,
      pulledCount: 1,
      message: `Pulled 1 crash report -> ${clientOutDir}`,
      reports: [
        {
          relativePath: 'Retired/JetsamEvent-2026.ips',
          localPath: path.join(clientOutDir, 'Retired', 'JetsamEvent-2026.ips'),
        },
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
});
