import { createTestHostEnvironment } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import path from 'node:path';
import { expect, test } from 'vitest';
import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import {
  createNetworkRuntime,
  emptyAppLogResult,
} from '../../../../__tests__/support/session-observability/internal/network-runtime-harness.ts';
import {
  makeSession,
  makeSessionStore,
  noopInvoke,
} from '../../../../__tests__/support/handlers/session-test-harness.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

test('network requires an active session before requesting a runtime binding', async () => {
  const sessionStore = makeSessionStore();

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'missing',
      command: 'network',
      positionals: ['dump'],
      flags: {},
    },
    sessionName: 'missing',
    logPath: path.join(sessionStore.resolveSessionDir('missing'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toEqual({
    ok: false,
    error: { code: 'SESSION_NOT_FOUND', message: 'network requires an active session' },
  });
});

test.each([
  ['dump', ''],
  ['dump', '0'],
  ['dump', '1.5'],
  ['log', '200.9'],
  ['dump', '2oops'],
  ['dump', '200.000000000000001'],
  ['log', '0x10'],
])('network %s rejects limit %s after runtime-fact admission', async (action, limit) => {
  const sessionStore = makeSessionStore();
  const session = makeSession('android-network', {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
  });
  sessionStore.publish(session.name, session);
  const runtime = createNetworkRuntime(session.device, async (input) =>
    emptyAppLogResult('android', input),
  );

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'network',
      positionals: [action, limit],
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
      code: 'INVALID_ARGS',
      message: 'network dump limit must be an integer in range 1..200',
    },
  });
  expect(runtime.uses).toEqual([{ required: [], preferred: ['networkDump'] }]);
  expect(runtime.networkDump).not.toHaveBeenCalled();
});

// An invalid redaction rule refuses the request before any binding that can query the device:
// the rules protect what the dump reads, so a scan they cannot compile never reaches a device.
test('network refuses an invalid redaction rule before binding a device', async () => {
  const sessionStore = makeSessionStore();
  const session = makeSession('android-network-invalid-rule', {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
  });
  sessionStore.publish(session.name, session);
  const runtime = createNetworkRuntime(session.device, async (input) =>
    emptyAppLogResult('android', input),
  );

  const response = await handleSessionCommands({
    host: createTestHostEnvironment({ env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' } }),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'network',
      positionals: ['dump'],
      flags: {},
    },
    sessionName: session.name,
    logPath: path.join(sessionStore.resolveSessionDir(session.name), 'daemon.log'),
    sessionStore,
    bindDevice: runtime.bindDevice,
    invoke: noopInvoke,
  });

  if (response === null || response.ok) {
    throw new Error('expected an invalid-pattern refusal');
  }
  expect(response.error.code).toBe('INVALID_ARGS');
  expect(response.error.message).toContain('AGENT_DEVICE_APP_LOG_REDACT_PATTERNS');
  expect(runtime.uses).toEqual([]);
  expect(runtime.networkDump).not.toHaveBeenCalled();
});
