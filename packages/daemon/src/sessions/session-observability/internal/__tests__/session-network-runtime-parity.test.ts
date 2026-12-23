import { createTestHostEnvironment } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import path from 'node:path';
import { expect, test } from 'vitest';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { BindDeviceRuntime } from '../../../../core/request-runtime-binding.ts';
import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import {
  makeSession,
  makeSessionStore,
  makeTestAppLogResource,
  noopInvoke,
} from '../../../../__tests__/support/handlers/session-test-harness.ts';
import { NETWORK_RUNTIME_PROJECTION_PARITY } from './session-network-runtime-parity-fixtures.ts';
import {
  createNetworkRuntime,
  emptyAppLogResult,
} from '../../../../__tests__/support/session-observability/internal/network-runtime-harness.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

test.each(NETWORK_RUNTIME_PROJECTION_PARITY)(
  'network $action preserves the $include projection through the request runtime',
  async ({ action, include }) => {
    const sessionName = `network-${action}-${include}`;
    const sessionStore = makeSessionStore();
    const outputPath = `/sessions/${sessionName}/app.log`;
    const session = makeSession(sessionName, {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
      booted: true,
    });
    sessionStore.publish(sessionName, {
      ...session,
      appBundleId: 'com.example.app',
      appLog: makeTestAppLogResource(session, {
        backend: 'android',
        state: 'active',
        startedAt: 123,
        outputPath,
      }),
    });

    const result = {
      source: 'app-log' as const,
      backend: 'android' as const,
      dump: {
        path: outputPath,
        exists: true,
        scannedLines: 1,
        matchedLines: 1,
        entries: [
          {
            method: 'GET',
            url: `https://example.test/${action}/${include}`,
            raw: 'GET https://example.test',
            line: 1,
          },
        ],
        include,
        limits: { maxEntries: 7, maxPayloadChars: 2048, maxScanLines: 4000 },
      },
      notes: ['runtime-owned capture'],
    };
    const runtime = createNetworkRuntime(session.device, async () => result);

    const response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: sessionName,
        command: 'network',
        positionals: [action, '7', include],
        flags: {},
      },
      sessionName,
      logPath: path.join(sessionStore.resolveSessionDir(sessionName), 'daemon.log'),
      sessionStore,
      bindDevice: runtime.bindDevice,
      invoke: noopInvoke,
    });

    expect(response?.ok).toBe(true);
    if (!response?.ok) return;
    expect(response.data?.entries).toEqual([
      expect.objectContaining({ url: `https://example.test/${action}/${include}` }),
    ]);
    expect(response.data?.include).toBe(include);
    expect(response.data?.notes).toContain('runtime-owned capture');
    expect(runtime.uses).toEqual([
      { required: [], preferred: ['networkDump'] },
      { required: ['networkDump'], preferred: [] },
    ]);
    expect(runtime.networkDump).toHaveBeenCalledWith({
      sessionId: sessionName,
      lifetimeId: expect.any(String),
      appBundleId: 'com.example.app',
      appLogSnapshot: { state: 'active', startedAt: 123 },
      maxEntries: 7,
      include,
      maxPayloadChars: 2048,
      maxScanLines: 4000,
    });
  },
);

test('network admission remains fail-closed before parsing invalid input', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('unsupported', {
    platform: 'harmonyos',
    id: 'harmony-device',
    name: 'Harmony device',
    kind: 'device',
  });
  sessionStore.publish(session.name, session);
  const runtime = createNetworkRuntime(session.device, async () => emptyAppLogResult('harmonyos'), {
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: 'Network capture is unavailable for this platform leaf.',
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'network',
      positionals: ['not-an-action'],
      flags: {},
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  expect(response).toEqual({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      message: 'network is not supported on this device',
      hint: 'Network capture is unavailable for this platform leaf.',
      details: { reason: 'unsupported-platform-leaf' },
    },
  });
  expect(runtime.uses).toEqual([{ required: [], preferred: ['networkDump'] }]);
  expect(runtime.networkDump).not.toHaveBeenCalled();
});

test('a provider whose capture is post-session reports that typed reason on the wire', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('provider-post-session', {
    platform: 'android',
    id: 'browserstack-device',
    name: 'BrowserStack device',
    kind: 'device',
  });
  sessionStore.publish(session.name, session);
  const runtime = createNetworkRuntime(
    session.device,
    // The answer the removed code produced: an empty dump that reads as "no traffic". The refusal
    // must win before this is reached, so an ok response here fails the assertions below.
    async () => emptyAppLogResult('android'),
    {
      available: false,
      reason: 'network-capture-post-session',
      hint: 'The provider publishes any network capture only after its session ends, on the provider dashboard.',
    },
    providerRuntimeOwner('browserstack', 'default'),
  );

  const response = await runNetwork(session.name, sessionStore, runtime.bindDevice);

  expect(response).toEqual({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      message: 'network is not supported on this device',
      hint: 'The provider publishes any network capture only after its session ends, on the provider dashboard.',
      details: { reason: 'network-capture-post-session' },
    },
  });
  expect(runtime.uses).toEqual([{ required: [], preferred: ['networkDump'] }]);
  expect(runtime.networkDump).not.toHaveBeenCalled();
});

test('an explicit web provider preserves empty-success projection', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('web-provider', {
    platform: 'web',
    id: 'browser',
    name: 'Browser',
    kind: 'device',
    target: 'desktop',
  });
  sessionStore.publish(session.name, session);
  const runtime = createNetworkRuntime(
    session.device,
    async () => ({ source: 'provider', backend: 'agent-browser', entries: [], notes: [] }),
    { available: true },
    providerRuntimeOwner('web', 'default'),
  );

  const response = await runNetwork(session.name, sessionStore, runtime.bindDevice);

  expect(response).toMatchObject({
    ok: true,
    data: {
      active: true,
      state: 'active',
      backend: 'agent-browser',
      entries: [],
      include: 'summary',
      matchedLines: 0,
      scannedLines: 0,
    },
  });
});

test.each(['browserstack', 'aws-device-farm', 'limrun'] as const)(
  '%s exact provider preserves canonical app-log empty success',
  async (provider) => {
    const sessionStore = makeSessionStore();
    const session = makeSession(provider, {
      platform: 'android',
      id: `${provider}-device`,
      name: `${provider} device`,
      kind: 'device',
    });
    sessionStore.publish(session.name, session);
    const runtime = createNetworkRuntime(
      session.device,
      async () => emptyAppLogResult('android'),
      { available: true },
      providerRuntimeOwner(provider, 'default'),
    );

    const response = await runNetwork(session.name, sessionStore, runtime.bindDevice);

    expect(response).toMatchObject({
      ok: true,
      data: {
        active: false,
        state: 'inactive',
        backend: 'android',
        entries: [],
      },
    });
  },
);

async function runNetwork(
  sessionName: string,
  sessionStore: ReturnType<typeof makeSessionStore>,
  bindDevice: BindDeviceRuntime,
) {
  return await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'network',
      positionals: ['dump'],
      flags: {},
    },
    sessionName,
    logPath: path.join(sessionStore.resolveSessionDir(sessionName), 'daemon.log'),
    sessionStore,
    bindDevice,
    invoke: noopInvoke,
  });
}
