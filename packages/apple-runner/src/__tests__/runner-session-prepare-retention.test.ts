import assert from 'node:assert/strict';
import net from 'node:net';
import { afterEach, beforeEach, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { IOS_SIMULATOR } from './device-fixtures.ts';
import { appleRunnerTestHost } from '../test-host.ts';
import {
  captureDiagnostics,
  makeClassifyOwnerLivenessViaMocks,
  makeBackgroundRunner,
  runnerResponse,
  RUNNER_CACHE_METADATA_FIXTURE,
  RUNNER_CACHE_KEY_FIXTURE,
} from './runner-session-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import {
  abortAllIosRunnerSessions,
  ensureRunnerSession,
  executeRunnerCommandWithSession,
  readRunnerSessionLiveness,
  releaseIosRunnerOnClose,
  releaseSpeculativeIosRunnerSession,
  retainPreparedIosRunnerSession,
  stopIosRunnerSession,
} from '../runner-session.ts';

// The lifetime of a runner that `prepare ios-runner` started during owned setup: no app session was
// ever opened against it, so no `close` will ever arm its idle stop or hand it off. Two callers
// during setup must still share one startup, and the runner must not outlive its bounded window.

const {
  mockCleanupTempFile,
  mockEnsureXctestrunArtifact,
  mockGetFreePort,
  mockIsProcessAlive,
  mockIsProcessGroupAlive,
  mockPrepareXctestrunWithEnv,
  mockReadProcessCommand,
  mockReadProcessStartTime,
  mockResolveExpectedRunnerCacheMetadata,
  mockResolveRunnerDerivedPath,
  mockRunAppleToolCommand,
  mockRunCmdBackground,
  mockRunXcrun,
  mockSendRunnerCommandOnce,
  mockSignalPidsBestEffort,
  mockSignalProcessGroupBestEffort,
  mockWaitForRunner,
} = vi.hoisted(() => ({
  mockCleanupTempFile: vi.fn(),
  mockEnsureXctestrunArtifact: vi.fn(),
  mockGetFreePort: vi.fn(),
  mockIsProcessAlive: vi.fn(),
  mockIsProcessGroupAlive: vi.fn(),
  mockPrepareXctestrunWithEnv: vi.fn(),
  mockReadProcessCommand: vi.fn((_pid: number) => null as string | null),
  mockReadProcessStartTime: vi.fn((_pid: number) => 'fixed-test-owner-start-time' as string | null),
  mockResolveExpectedRunnerCacheMetadata: vi.fn(),
  mockResolveRunnerDerivedPath: vi.fn(),
  mockRunAppleToolCommand: vi.fn(),
  mockRunCmdBackground: vi.fn(),
  mockRunXcrun: vi.fn(),
  mockSendRunnerCommandOnce: vi.fn(),
  mockSignalPidsBestEffort: vi.fn(),
  mockSignalProcessGroupBestEffort: vi.fn(),
  mockWaitForRunner: vi.fn(),
}));

const TEST_OWNER_START_TIME = 'fixed-test-owner-start-time';

vi.mock('../runner-io.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-io.ts')>('../runner-io.ts');
  return { ...actual, cleanupTempFile: mockCleanupTempFile, getFreePort: mockGetFreePort };
});

vi.mock('../runner-transport.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-transport.ts')>('../runner-transport.ts');
  return { ...actual, sendRunnerCommandOnce: mockSendRunnerCommandOnce };
});

vi.mock('../runner-xctestrun.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-xctestrun.ts')>('../runner-xctestrun.ts');
  return {
    ...actual,
    ensureXctestrunArtifact: mockEnsureXctestrunArtifact,
    prepareXctestrunWithEnv: mockPrepareXctestrunWithEnv,
    resolveExpectedRunnerCacheMetadata: mockResolveExpectedRunnerCacheMetadata,
    resolveRunnerDerivedPath: mockResolveRunnerDerivedPath,
  };
});

vi.mock('../runner-startup-transport.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-startup-transport.ts')>(
    '../runner-startup-transport.ts',
  );
  return { ...actual, waitForRunner: mockWaitForRunner };
});

let listener: net.Server;
let connections: net.Socket[];

beforeEach(async () => {
  appleRunnerTestHost.update({
    runCmdBackground: mockRunCmdBackground,
    isProcessAlive: mockIsProcessAlive,
    isProcessGroupAlive: mockIsProcessGroupAlive,
    readProcessCommand: mockReadProcessCommand,
    readProcessStartTime: mockReadProcessStartTime,
    signalPidsBestEffort: mockSignalPidsBestEffort,
    signalProcessGroupBestEffort: mockSignalProcessGroupBestEffort,
    runAppleToolCommand: mockRunAppleToolCommand,
    runXcrun: mockRunXcrun,
    leaseOwnerStateDir: () => undefined,
    classifyOwnerLiveness: makeClassifyOwnerLivenessViaMocks({
      isProcessAlive: (pid) => Boolean(mockIsProcessAlive(pid)),
      readProcessStartTime: (pid) => (mockReadProcessStartTime(pid) as string | null) ?? null,
    }),
  });
  await abortAllIosRunnerSessions();
  vi.resetAllMocks();
  connections = [];
  // The runner's own listener: retention only keeps a Simulator runner whose listener it has
  // observed, so the window is armed against a real socket, not a mocked port.
  listener = net.createServer((socket) => connections.push(socket));
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as net.AddressInfo).port;
  process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR = mkdtempForTestSync(
    'agent-device-runner-prepare-retention-',
  );
  process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = '600000';
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockEnsureXctestrunArtifact.mockResolvedValue({
    xctestrunPath: '/tmp/base-runner.xctestrun',
    derived: '/tmp/derived',
    cacheKey: RUNNER_CACHE_KEY_FIXTURE,
    cache: 'miss',
    artifact: 'rebuilt',
    buildMs: 12,
    xctestrunPathSource: 'build',
  });
  mockGetFreePort.mockResolvedValue(port);
  mockPrepareXctestrunWithEnv.mockResolvedValue({
    xctestrunPath: '/tmp/session-runner.xctestrun',
    jsonPath: '/tmp/session-runner.json',
  });
  mockResolveExpectedRunnerCacheMetadata.mockReturnValue(RUNNER_CACHE_METADATA_FIXTURE);
  mockResolveRunnerDerivedPath.mockReturnValue('/tmp/derived');
  mockRunCmdBackground.mockReturnValue(makeBackgroundRunner(4242));
  mockRunAppleToolCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockIsProcessAlive.mockReturnValue(true);
  mockIsProcessGroupAlive.mockReturnValue(false);
  mockReadProcessCommand.mockReturnValue(null);
  mockReadProcessStartTime.mockImplementation((pid: number) =>
    pid === process.pid ? TEST_OWNER_START_TIME : null,
  );
  mockWaitForRunner.mockImplementation(async () => runnerResponse({ uptimeMs: 1 }));
  mockSendRunnerCommandOnce.mockImplementation(async () => runnerResponse({ uptimeMs: 1 }));
});

afterEach(async () => {
  delete process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS;
  await abortAllIosRunnerSessions();
  for (const socket of connections.splice(0)) socket.destroy();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
});

function deviceNamed(id: string): DeviceInfo {
  return { ...IOS_SIMULATOR, id };
}

/** A runner that started and answered its health check: the state a prepare leaves behind. */
async function preparedRunner(
  device: DeviceInfo,
  options: Parameters<typeof ensureRunnerSession>[1] = {},
) {
  const session = await ensureRunnerSession(device, { retainUnclaimedRunner: true, ...options });
  await executeRunnerCommandWithSession(
    device,
    session,
    { command: 'uptime' },
    '/tmp/runner.log',
    5_000,
  );
  return session;
}

test('two callers during setup join one runner startup', async () => {
  const device = deviceNamed('prepare-retention-joining');
  let openStartupGate!: () => void;
  const startupGate = new Promise<void>((resolve) => {
    openStartupGate = resolve;
  });
  mockGetFreePort.mockImplementationOnce(async () => {
    await startupGate;
    return (listener.address() as net.AddressInfo).port;
  });

  const first = ensureRunnerSession(device, {});
  // The second caller arrives while the first still holds the session lock.
  const second = ensureRunnerSession(device, {});
  openStartupGate();
  const [one, two] = await Promise.all([first, second]);

  assert.equal(one.sessionId, two.sessionId, 'the joiner got the same runner');
  assert.equal(mockRunCmdBackground.mock.calls.length, 1, 'and only one runner was launched');
});

test('a prepare-started runner nobody claimed expires on the idle window with no session ever opened', async () => {
  const device = deviceNamed('prepare-retention-idle-expiry');
  const session = await preparedRunner(device);
  process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = '40';

  const diagnostics = await captureDiagnostics(async () => {
    await retainPreparedIosRunnerSession(session);
    // Past the window: nothing else runs here, so only the armed timer can stop the runner.
    await new Promise((resolve) => setTimeout(resolve, 250));
  });

  assert.match(diagnostics, /"phase":"ios_runner_idle_stop_scheduled"/);
  assert.match(diagnostics, /"phase":"ios_runner_idle_stop"/);
  assert.equal(readRunnerSessionLiveness(device.id), null, 'the unused runner is gone');
});

// An explicit prepare asks for its runner, so it is not the speculative work an observation-only
// open releases. The window armed above is what bounds it instead.
test('a prepare-started runner is not the speculative work an observation-only plan releases', async () => {
  const device = deviceNamed('prepare-retention-not-speculative');
  const session = await preparedRunner(device);
  await retainPreparedIosRunnerSession(session);

  assert.equal(await releaseSpeculativeIosRunnerSession(device.id), false);
  assert.deepEqual(readRunnerSessionLiveness(device.id), {
    sessionId: session.sessionId,
    liveness: 'ready',
  });
});

// Readiness the prepare reported is tied to the artifact it started from: a new package changes the
// cache the next caller expects, and that generation is replaced rather than reused.
test('a prepared runner whose artifact no longer matches the expected cache is replaced', async () => {
  const device = deviceNamed('prepare-retention-new-package');
  const session = await preparedRunner(device);
  await retainPreparedIosRunnerSession(session);

  // What a new package or toolchain changes first is the derived directory the runner was built in.
  mockResolveRunnerDerivedPath.mockReturnValue('/tmp/derived-from-a-newer-package');

  const next = await ensureRunnerSession(device, {});

  assert.notEqual(next.sessionId, session.sessionId, 'the stale generation was replaced');
  assert.equal(
    mockRunCmdBackground.mock.calls.length,
    2,
    'and a runner was launched for the new one',
  );
});

test('readiness leaves a prepared idle timer armed until a real command claims it', async () => {
  const device = deviceNamed('prepare-retention-reuse-cancels');
  const session = await preparedRunner(device);
  assert.equal(await retainPreparedIosRunnerSession(session), true);
  const retention = session.retention;
  assert.ok(retention);

  const reused = await ensureRunnerSession(device, {});
  assert.equal(reused.sessionId, session.sessionId);
  await executeRunnerCommandWithSession(device, reused, { command: 'uptime' }, undefined, 5_000);
  assert.equal(reused.retention, retention);

  await executeRunnerCommandWithSession(
    device,
    reused,
    { command: 'tap', x: 1, y: 1 },
    undefined,
    5_000,
  );
  assert.equal(reused.retention, undefined);
  assert.equal(reused.preparedUnclaimed, undefined);
});

test('a command cancelled before dispatch preserves the prepared idle timer', async () => {
  const device = deviceNamed('prepare-retention-before-dispatch');
  const session = await preparedRunner(device);
  assert.equal(await retainPreparedIosRunnerSession(session), true);
  const retention = session.retention;
  assert.ok(retention);
  mockSendRunnerCommandOnce.mockClear();

  await assert.rejects(
    executeRunnerCommandWithSession(
      device,
      session,
      { command: 'tap', x: 1, y: 1 },
      undefined,
      5_000,
      AbortSignal.abort(),
    ),
  );
  assert.equal(mockSendRunnerCommandOnce.mock.calls.length, 0);
  assert.equal(session.retention, retention);
  assert.equal(session.preparedUnclaimed, true);
});

test('a command cancelled before dispatch leaves a speculative runner releasable', async () => {
  const device = deviceNamed('speculative-before-dispatch');
  const session = await preparedRunner(device, {
    retainUnclaimedRunner: undefined,
    speculative: true,
  });

  await assert.rejects(
    executeRunnerCommandWithSession(
      device,
      session,
      { command: 'tap', x: 1, y: 1 },
      undefined,
      5_000,
      AbortSignal.abort(),
    ),
  );
  assert.equal(await releaseSpeculativeIosRunnerSession(device.id), true);
  assert.equal(readRunnerSessionLiveness(device.id), null);
});

test.each([false, true])(
  'prepare preserves an existing runner’s retention (idle=%s)',
  async (idle) => {
    const device = deviceNamed('prepare-retention-existing');
    const session = await preparedRunner(device, { retainUnclaimedRunner: undefined });
    if (idle) await releaseIosRunnerOnClose(device.id, { retain: true });
    const originalRetention = session.retention;
    assert.equal(Boolean(originalRetention), idle);

    const reused = await ensureRunnerSession(device, { retainUnclaimedRunner: true });
    assert.equal(reused, session);
    assert.equal(await retainPreparedIosRunnerSession(reused), true);
    assert.equal(reused.retention, originalRetention);
  },
);

test('a busy prepare-started runner stays registered when it cannot be retained', async () => {
  const device = deviceNamed('prepare-retention-busy');
  const session = await preparedRunner(device);
  session.runnerMainThreadBusy = true;

  assert.equal(await retainPreparedIosRunnerSession(session), false);
  assert.ok(session.retention);
  assert.deepEqual(readRunnerSessionLiveness(device.id), {
    sessionId: session.sessionId,
    liveness: 'ready',
  });
});

test('a prepared runner whose listener was lost is disposed when retention refuses it', async () => {
  const device = deviceNamed('prepare-retention-listener-lost');
  const session = await preparedRunner(device);
  assert.ok(session.listenerWatch);
  session.listenerWatch.close();

  assert.equal(await retainPreparedIosRunnerSession(session), false);
  assert.equal(readRunnerSessionLiveness(device.id), null);
});

test('a different lease waits for protected exchanges after the first command claims the runner', async () => {
  const device = deviceNamed('prepare-retention-other-lease-busy');
  const session = await preparedRunner(device, { runnerLeaseContext: { leaseId: 'first' } });
  const submitted = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  mockSendRunnerCommandOnce.mockImplementationOnce(async () => {
    submitted.resolve();
    return await response.promise;
  });
  const command = executeRunnerCommandWithSession(
    device,
    session,
    { command: 'tap', x: 1, y: 1 },
    undefined,
    5_000,
  );
  try {
    await submitted.promise;
    await executeRunnerCommandWithSession(
      device,
      session,
      { command: 'tap', x: 2, y: 2 },
      undefined,
      5_000,
    );
    assert.equal(session.preparedUnclaimed, undefined);
    await assert.rejects(
      ensureRunnerSession(device, { runnerLeaseContext: { leaseId: 'second' } }),
      { code: 'DEVICE_IN_USE' },
    );
    assert.equal(readRunnerSessionLiveness(device.id)?.sessionId, session.sessionId);
  } finally {
    response.resolve(runnerResponse({ uptimeMs: 1 }));
    await command;
  }
});

test('listener loss waits for the first command to settle before rechecking retention', async () => {
  const device = deviceNamed('prepare-retention-listener-lost-exchange');
  const session = await preparedRunner(device);
  assert.equal(await retainPreparedIosRunnerSession(session), true);
  const submitted = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  mockSendRunnerCommandOnce.mockImplementationOnce(async () => {
    submitted.resolve();
    return await response.promise;
  });
  const command = executeRunnerCommandWithSession(
    device,
    session,
    { command: 'tap', x: 1, y: 1 },
    undefined,
    5_000,
  );
  try {
    await submitted.promise;
    await vi.waitFor(() => assert.ok(connections.length > 0));
    for (const socket of connections) socket.destroy();
    await vi.waitFor(() => assert.equal(session.listenerWatch?.lost, true));
    assert.equal(session.state, 'ready');
  } finally {
    response.resolve(runnerResponse({ uptimeMs: 1 }));
    await command;
  }
  assert.equal(readRunnerSessionLiveness(device.id)?.sessionId, session.sessionId);
});

test('a different lease cannot reuse a sessionless prepared generation', async () => {
  const device = deviceNamed('prepare-retention-other-lease');
  const session = await preparedRunner(device, { runnerLeaseContext: { leaseId: 'first' } });
  await retainPreparedIosRunnerSession(session);

  const next = await ensureRunnerSession(device, { runnerLeaseContext: { leaseId: 'second' } });

  assert.notEqual(next.sessionId, session.sessionId);
  assert.equal(mockRunCmdBackground.mock.calls.length, 2);
});

test('a stop that lands while a runner is still starting retires that startup instead of leaking it', async () => {
  const device = deviceNamed('prepare-retention-stop-during-start');
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  mockGetFreePort.mockImplementationOnce(async () => {
    await gate;
    return (listener.address() as net.AddressInfo).port;
  });

  const starting = ensureRunnerSession(device, {});
  const stopping = stopIosRunnerSession(device.id);
  openGate();
  // The startup that a teardown overtook reports the cancellation and registers nothing.
  await assert.rejects(starting);
  await stopping;

  assert.equal(readRunnerSessionLiveness(device.id), null);
  // The later command starts its own runner rather than joining the retired generation, and the
  // retired startup never got as far as launching a process.
  const next = await ensureRunnerSession(device, {});
  assert.equal(next.state, 'starting');
  assert.equal(mockRunCmdBackground.mock.calls.length, 1);
});
