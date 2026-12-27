import assert from 'node:assert/strict';
import net from 'node:net';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_SIMULATOR } from './device-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import { appleRunnerTestHost } from '../test-host.ts';

// #5276: the runner app can die (a SpringBoard restart, a permissions reset) while its
// xcodebuild outlives it for seconds to minutes. The session's listener watch is the one fact
// that sees it: a watch that connected and then saw its connection close proves the listener is
// gone, whatever the process axis says. These tests run the real session lifecycle against a
// fake listener and kill the watched connection to reproduce that window.

const {
  mockDisposeRunnerSession,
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
  mockDisposeRunnerSession: vi.fn(),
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

vi.mock('../runner-io.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-io.ts')>('../runner-io.ts');
  return {
    ...actual,
    getFreePort: mockGetFreePort,
  };
});

vi.mock('../runner-disposal.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-disposal.ts')>('../runner-disposal.ts');
  return {
    ...actual,
    disposeRunnerSession: mockDisposeRunnerSession,
  };
});

vi.mock('../runner-startup-transport.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-startup-transport.ts')>(
    '../runner-startup-transport.ts',
  );
  return {
    ...actual,
    waitForRunner: mockWaitForRunner,
  };
});

vi.mock('../runner-transport.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-transport.ts')>('../runner-transport.ts');
  return {
    ...actual,
    sendRunnerCommandOnce: mockSendRunnerCommandOnce,
  };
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

import {
  abortAllIosRunnerSessions,
  ensureRunnerSession,
  readRunnerSessionLiveness,
  stopIosRunnerSession,
} from '../runner-session.ts';
import { executeRunnerCommand } from '../runner-lifecycle.ts';
import { disposeRunnerSession } from '../runner-disposal.ts';
import { resetRunnerRecycleLedgerForTests } from '../runner-recycle-ledger.ts';
import {
  captureDiagnostics,
  makeBackgroundRunner,
  makeClassifyOwnerLivenessViaMocks,
  runnerResponse,
  RUNNER_CACHE_METADATA_FIXTURE,
  RUNNER_CACHE_KEY_FIXTURE,
} from './runner-session-fixtures.ts';

const TAP = { command: 'tap', x: 120, y: 240 } as const;
const LOG_PATH = '/tmp/runner.log';

let listener: net.Server | undefined;
const connections: net.Socket[] = [];

/** Binds the fake runner listener and points the port allocator at it. */
async function startFakeRunnerListener(): Promise<void> {
  const server = net.createServer((socket) => connections.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  listener = server;
  mockGetFreePort.mockResolvedValue((server.address() as net.AddressInfo).port);
}

/** Gives the watch socket's own `connect` handler room to run before the connection is killed. */
async function settleWatchConnect(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * Kills the runner app the way SpringBoard does in #5276: the watched listener connection dies
 * while `xcodebuild` stays alive. The process axis keeps answering `true` for the whole file.
 */
async function killRunnerApp(): Promise<void> {
  for (const socket of connections.splice(0)) socket.destroy();
}

async function waitForLivenessGone(deviceId: string): Promise<void> {
  await vi.waitFor(() => assert.equal(readRunnerSessionLiveness(deviceId)?.liveness, 'gone'));
}

async function serveFirstCommandAndAttachWatch(
  deviceId: string,
  requestId = `${deviceId}-first`,
): Promise<string> {
  await executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
    requestId,
    logPath: LOG_PATH,
  });
  const sessionId = readRunnerSessionLiveness(deviceId)?.sessionId;
  assert.ok(sessionId);
  await vi.waitFor(() => assert.equal(connections.length, 1));
  await settleWatchConnect();
  return sessionId;
}

beforeEach(async () => {
  appleRunnerTestHost.update({
    isRequestCanceled: () => false,
    getRequestSignal: () => undefined,
    leaseOwnerStateDir: () => undefined,
    runCmdBackground: mockRunCmdBackground,
    isProcessAlive: mockIsProcessAlive,
    isProcessGroupAlive: mockIsProcessGroupAlive,
    readProcessCommand: mockReadProcessCommand,
    readProcessStartTime: mockReadProcessStartTime,
    signalPidsBestEffort: mockSignalPidsBestEffort,
    signalProcessGroupBestEffort: mockSignalProcessGroupBestEffort,
    runAppleToolCommand: mockRunAppleToolCommand,
    runXcrun: mockRunXcrun,
    classifyOwnerLiveness: makeClassifyOwnerLivenessViaMocks({
      isProcessAlive: (pid) => Boolean(mockIsProcessAlive(pid)),
      readProcessStartTime: (pid) => (mockReadProcessStartTime(pid) as string | null) ?? null,
    }),
  });
  await abortAllIosRunnerSessions();
  vi.resetAllMocks();
  const actualDisposal =
    await vi.importActual<typeof import('../runner-disposal.ts')>('../runner-disposal.ts');
  vi.mocked(disposeRunnerSession).mockImplementation(async (session, options) =>
    actualDisposal.disposeRunnerSession(session, options),
  );
  resetRunnerRecycleLedgerForTests();
  process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR = mkdtempForTestSync(
    'agent-device-listener-loss-test-',
  );
  delete process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS;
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
  mockPrepareXctestrunWithEnv.mockResolvedValue({
    xctestrunPath: '/tmp/session-runner.xctestrun',
    jsonPath: '/tmp/session-runner.json',
  });
  mockResolveExpectedRunnerCacheMetadata.mockReturnValue(RUNNER_CACHE_METADATA_FIXTURE);
  mockResolveRunnerDerivedPath.mockReturnValue('/tmp/derived');
  mockRunCmdBackground.mockReturnValue(makeBackgroundRunner(4242));
  mockRunAppleToolCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  // xcodebuild stays alive throughout this file: the process axis never says gone here, so every
  // `gone` reading below can only have come from the watched listener (#5276).
  mockIsProcessAlive.mockReturnValue(true);
  mockIsProcessGroupAlive.mockReturnValue(false);
  mockReadProcessCommand.mockReturnValue(null);
  mockReadProcessStartTime.mockImplementation((pid: number) =>
    pid === process.pid ? 'fixed-test-owner-start-time' : null,
  );
  // A fresh Response per call: its body is readable exactly once.
  mockWaitForRunner.mockImplementation(async () => runnerResponse({ uptimeMs: 1 }));
  mockSendRunnerCommandOnce.mockImplementation(async () => runnerResponse({ tapped: true }));
});

afterEach(async () => {
  for (const socket of connections.splice(0)) socket.destroy();
  const server = listener;
  listener = undefined;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('a ready session whose watched listener proved lost is recycled before its next command while its xcodebuild lives', async () => {
  const deviceId = 'runner-listener-loss-recycle';
  await startFakeRunnerListener();

  let firstSessionId: string | undefined;
  const diagnostics = await captureDiagnostics(async () => {
    firstSessionId = await serveFirstCommandAndAttachWatch(deviceId);

    await killRunnerApp();
    await waitForLivenessGone(deviceId);

    const replacement = await executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
      requestId: `${deviceId}-second`,
      logPath: LOG_PATH,
    });
    assert.deepEqual(replacement, { tapped: true });
  });

  assert.notEqual(
    readRunnerSessionLiveness(deviceId)?.sessionId,
    firstSessionId,
    'the replacement is a different generation',
  );
  assert.equal(mockRunCmdBackground.mock.calls.length, 2, 'exactly one replacement launch');
  assert.equal(
    vi
      .mocked(disposeRunnerSession)
      .mock.calls.filter(([session]) => session.sessionId === firstSessionId).length,
    1,
    'the lost generation is disposed exactly once',
  );
  assert.match(diagnostics, /"phase":"ios_runner_session_invalidated"/);
  assert.match(diagnostics, /"reason":"runner_listener_lost"/);
  // Each command was written exactly once: nothing was lost to the dead generation and nothing
  // replayed onto it.
  assert.equal(mockSendRunnerCommandOnce.mock.calls.length, 2);
});

test('concurrent callers recycle a listener-lost session once and share the replacement', async () => {
  const deviceId = 'runner-listener-loss-concurrent';
  await startFakeRunnerListener();

  const firstSessionId = await serveFirstCommandAndAttachWatch(deviceId);
  await killRunnerApp();
  await waitForLivenessGone(deviceId);

  const [a, b] = await Promise.all([
    executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
      requestId: `${deviceId}-a`,
      logPath: LOG_PATH,
    }),
    executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
      requestId: `${deviceId}-b`,
      logPath: LOG_PATH,
    }),
  ]);

  assert.deepEqual(a, { tapped: true });
  assert.deepEqual(b, { tapped: true });
  assert.equal(
    mockRunCmdBackground.mock.calls.length,
    2,
    'concurrent callers paid for one replacement boot behind the session lock',
  );
  assert.notEqual(readRunnerSessionLiveness(deviceId)?.sessionId, firstSessionId);
});

test('a failed replacement stops the command without another launch and stays free for the next request', async () => {
  const deviceId = 'runner-listener-loss-failed-replacement';
  await startFakeRunnerListener();

  await serveFirstCommandAndAttachWatch(deviceId);
  await killRunnerApp();
  await waitForLivenessGone(deviceId);

  mockEnsureXctestrunArtifact.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'xctestrun build exploded'),
  );
  await assert.rejects(
    executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
      requestId: `${deviceId}-second`,
      logPath: LOG_PATH,
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.message.includes('xctestrun build exploded') &&
      error.details?.dispatched === 'no',
  );
  assert.equal(
    mockRunCmdBackground.mock.calls.length,
    1,
    'the failed replacement launched nothing behind the failure',
  );
  assert.equal(readRunnerSessionLiveness(deviceId), null, 'the lost generation left the registry');
  assert.equal(
    mockSendRunnerCommandOnce.mock.calls.length,
    1,
    'nothing was written toward a replacement that never booted',
  );

  // A failed boot stays free: the next request pays for its own single attempt and recovers.
  await executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
    requestId: `${deviceId}-third`,
    logPath: LOG_PATH,
  });
  assert.equal(mockRunCmdBackground.mock.calls.length, 2);
});

test('a healthy watched listener keeps reuse free of launches and probe connections', async () => {
  const deviceId = 'runner-listener-loss-healthy-reuse';
  await startFakeRunnerListener();

  const firstSessionId = await serveFirstCommandAndAttachWatch(deviceId);

  const diagnostics = await captureDiagnostics(async () => {
    const reused = await executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
      requestId: `${deviceId}-second`,
      logPath: LOG_PATH,
    });
    assert.deepEqual(reused, { tapped: true });
  });

  assert.equal(mockRunCmdBackground.mock.calls.length, 1, 'reuse launched nothing');
  assert.equal(connections.length, 1, 'reuse opened no probe connection');
  assert.equal(readRunnerSessionLiveness(deviceId)?.sessionId, firstSessionId);
  assert.equal(readRunnerSessionLiveness(deviceId)?.liveness, 'ready');
  assert.match(diagnostics, /"phase":"ios_runner_session_reuse"/);
});

test('the listener-loss replacement is charged to the request ledger and a second loss in one request stops', async () => {
  const deviceId = 'runner-listener-loss-ledger';
  await startFakeRunnerListener();

  // All three commands below share one request id: the ledger keys recovery on the request.
  await serveFirstCommandAndAttachWatch(deviceId, deviceId);
  await killRunnerApp();
  await waitForLivenessGone(deviceId);

  // The request already used a session, so this replacement boot passes the recycle gate once.
  await executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
    requestId: deviceId,
    logPath: LOG_PATH,
  });
  assert.equal(mockRunCmdBackground.mock.calls.length, 2);
  const replacement = readRunnerSessionLiveness(deviceId);
  assert.ok(replacement);

  // The replacement's own watch is the connection left after the kill drained the list; losing it
  // again within the same request meets the spent recycle budget instead of another boot.
  await vi.waitFor(() => assert.equal(connections.length, 1));
  await settleWatchConnect();
  await killRunnerApp();
  await waitForLivenessGone(deviceId);

  await assert.rejects(
    executeRunnerCommand({ ...IOS_SIMULATOR, id: deviceId }, TAP, {
      requestId: deviceId,
      logPath: LOG_PATH,
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.recovery === 'runner_recycle_budget_exhausted' &&
      error.details?.dispatched === 'no',
  );
  assert.equal(mockRunCmdBackground.mock.calls.length, 2, 'no boot beyond the one recycle');
  assert.equal(
    readRunnerSessionLiveness(deviceId)?.sessionId,
    replacement.sessionId,
    'a spent budget keeps the current session instead of tearing it down',
  );
});

test('an owner-closed watch during pending disposal keeps draining visible while an unexpected loss still reads gone', async () => {
  const deviceId = 'runner-listener-loss-owner-close';
  await startFakeRunnerListener();

  await serveFirstCommandAndAttachWatch(deviceId);
  const session = await ensureRunnerSession({ ...IOS_SIMULATOR, id: deviceId }, {});
  assert.equal(session.sessionId, readRunnerSessionLiveness(deviceId)?.sessionId);

  // A graceful stop hangs on its shutdown probe: the owner has closed the watch, but the session
  // is being taken down, not lost (#5743).
  let resolveShutdown!: (response: Response) => void;
  mockWaitForRunner.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveShutdown = resolve;
      }),
  );
  const stopping = stopIosRunnerSession(deviceId);
  await vi.waitFor(() => assert.equal(session.state, 'draining'));
  assert.equal(session.listenerWatch?.connected, true);
  assert.equal(session.listenerWatch?.lost, true);
  assert.equal(
    readRunnerSessionLiveness(deviceId)?.liveness,
    'draining',
    'an owner-closed watch during teardown is not proved listener loss',
  );

  resolveShutdown(runnerResponse({ uptimeMs: 1 }));
  await stopping;
  assert.equal(session.state, 'stopped');
  assert.equal(readRunnerSessionLiveness(deviceId), null);

  // Control: the same watch shape lost by its peer on a ready session is unexpected listener loss.
  connections.splice(0);
  await serveFirstCommandAndAttachWatch(deviceId, `${deviceId}-second`);
  await killRunnerApp();
  await waitForLivenessGone(deviceId);
});
