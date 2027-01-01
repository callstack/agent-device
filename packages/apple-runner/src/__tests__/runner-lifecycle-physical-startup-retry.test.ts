import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { appleRunnerTestHost } from '../test-host.ts';
import { Deadline } from '../host.ts';
import { IOS_DEVICE, IOS_SIMULATOR } from './device-fixtures.ts';
import {
  createTestRequestCancellation,
  makeRunnerArtifact,
  makeRunnerSession,
  runnerConnectFailure,
} from './runner-session-fixtures.ts';

const {
  mockEnsureRunnerSession,
  mockExecuteRunnerCommandWithSession,
  mockEmitDiagnostic,
  mockReadRunnerSessionLiveness,
  mockInvalidateRunnerSession,
  mockMarkRunnerXctestrunArtifactBadForRun,
} = vi.hoisted(() => ({
  mockEnsureRunnerSession: vi.fn(),
  mockExecuteRunnerCommandWithSession: vi.fn(),
  mockEmitDiagnostic: vi.fn(),
  mockReadRunnerSessionLiveness: vi.fn(),
  mockInvalidateRunnerSession: vi.fn(),
  mockMarkRunnerXctestrunArtifactBadForRun: vi.fn(),
}));

vi.mock('../runner-session.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-session.ts')>('../runner-session.ts');
  return {
    ...actual,
    ensureRunnerSession: mockEnsureRunnerSession,
    executeRunnerCommandWithSession: mockExecuteRunnerCommandWithSession,
    readRunnerSessionLiveness: mockReadRunnerSessionLiveness,
    invalidateRunnerSession: mockInvalidateRunnerSession,
  };
});

vi.mock('../runner-xctestrun.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-xctestrun.ts')>('../runner-xctestrun.ts');
  return {
    ...actual,
    markRunnerXctestrunArtifactBadForRun: mockMarkRunnerXctestrunArtifactBadForRun,
  };
});

import {
  notifyIosRunnerAppRelaunched,
  prepareIosRunner,
  prewarmIosRunnerSession,
  runAppleRunnerCommand,
} from '../index.ts';
import { resetRunnerRecycleLedgerForTests } from '../runner-recycle-ledger.ts';

const requestCancellation = createTestRequestCancellation();
const { isRequestCanceled } = requestCancellation;

beforeEach(() => {
  vi.resetAllMocks();
  resetRunnerRecycleLedgerForTests();
  mockReadRunnerSessionLiveness.mockReturnValue(null);
  mockMarkRunnerXctestrunArtifactBadForRun.mockResolvedValue(undefined);
  requestCancellation.reset();
  appleRunnerTestHost.update({
    emitDiagnostic: mockEmitDiagnostic,
    isRequestCanceled,
    getRequestSignal: () => undefined,
  });
});

test('a cold physical start that uses its startup window returns the first error instead of restarting in the same request', async () => {
  const coldSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'starting',
  });
  const firstError = runnerConnectFailure('runner_connect_refused');
  mockEnsureRunnerSession.mockResolvedValueOnce(coldSession);
  mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(firstError);

  await assert.rejects(
    () => runAppleRunnerCommand(IOS_DEVICE, { command: 'tap', x: 120, y: 240 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, firstError.message);
      assert.equal(error.details?.runnerConnectFailureReason, 'runner_connect_refused');
      assert.equal(error.details?.runnerRestarted, undefined);
      return true;
    },
  );

  assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
  assert.deepEqual(mockInvalidateRunnerSession.mock.calls, [
    [coldSession, 'runner_connect_failed_before_command_send'],
  ]);
});

test('a cold physical start whose XCTest runner exits early returns that first error even with a preflight marker', async () => {
  const coldSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'starting',
  });
  const earlyExit = new AppError('COMMAND_FAILED', 'Runner exited early', {
    runnerConnectFailureReason: 'xcodebuild_exited_early',
    runnerReadinessPreflightFailed: true,
  });
  mockEnsureRunnerSession.mockResolvedValueOnce(coldSession);
  mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(earlyExit);

  await assert.rejects(
    () => runAppleRunnerCommand(IOS_DEVICE, { command: 'tap', x: 120, y: 240 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Runner exited early');
      assert.equal(error.details?.runnerConnectFailureReason, 'xcodebuild_exited_early');
      assert.equal(error.details?.runnerRestarted, undefined);
      return true;
    },
  );

  assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
  assert.deepEqual(mockInvalidateRunnerSession.mock.calls, [
    [coldSession, 'runner_connect_failed_before_command_send'],
  ]);
});

test('prepareIosRunner does not start a second runner in the same request after a cold physical start exhausts its window', async () => {
  const coldSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'starting',
  });
  const firstError = runnerConnectFailure('runner_connect_refused');
  mockEnsureRunnerSession.mockResolvedValueOnce(coldSession);
  mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(firstError);

  await assert.rejects(
    () => prepareIosRunner(IOS_DEVICE, { buildTimeoutMs: 300_000 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, firstError.message);
      assert.equal(error.details?.runnerConnectFailureReason, 'runner_connect_refused');
      return true;
    },
  );

  assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
  assert.deepEqual(mockInvalidateRunnerSession.mock.calls, [
    [coldSession, 'prepare_runner_health_failed'],
  ]);
});

test('prepareIosRunner with a prepareDeadline still repairs a damaged cached physical runner artifact', async () => {
  const restoredArtifact = makeRunnerArtifact({
    xctestrunPath: '/tmp/restored.xctestrun',
    cache: 'exact',
    artifact: 'valid',
  });
  const rebuiltArtifact = makeRunnerArtifact({
    xctestrunPath: '/tmp/rebuilt.xctestrun',
    cache: 'miss',
    artifact: 'rebuilt',
    buildMs: 123,
  });
  const restoredSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'starting',
    xctestrunPath: restoredArtifact.xctestrunPath,
    xctestrunArtifact: restoredArtifact,
  });
  const retrySession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8101,
    state: 'starting',
    xctestrunPath: restoredArtifact.xctestrunPath,
    xctestrunArtifact: restoredArtifact,
  });
  const rebuiltSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8102,
    state: 'starting',
    xctestrunPath: rebuiltArtifact.xctestrunPath,
    xctestrunArtifact: rebuiltArtifact,
  });

  mockEnsureRunnerSession
    .mockResolvedValueOnce(restoredSession)
    .mockResolvedValueOnce(retrySession)
    .mockResolvedValueOnce(rebuiltSession);
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(runnerConnectFailure('runner_connect_refused'))
    .mockRejectedValueOnce(runnerConnectFailure('runner_connect_refused'))
    .mockResolvedValueOnce({ uptimeMs: 42 });

  const result = await prepareIosRunner(IOS_DEVICE, {
    buildTimeoutMs: 300_000,
    prepareDeadline: Deadline.fromTimeoutMs(300_000),
  });

  assert.equal(result.cache, 'miss');
  assert.equal(result.artifact, 'rebuilt');
  assert.equal(result.xctestrunPath, '/tmp/rebuilt.xctestrun');
  assert.equal(result.recoveryReason, 'Runner did not accept connection');
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 3);
  assert.equal(
    (mockEnsureRunnerSession.mock.calls[2]?.[1] as Record<string, unknown> | undefined)
      ?.forceRunnerXctestrunRebuild,
    true,
  );
  assert.deepEqual(mockMarkRunnerXctestrunArtifactBadForRun.mock.calls, [
    [restoredArtifact, 'Runner did not accept connection'],
  ]);
  assert.deepEqual(mockInvalidateRunnerSession.mock.calls, [
    [restoredSession, 'prepare_runner_health_retry'],
    [retrySession, 'prepare_cached_runner_health_failed'],
  ]);
});

test('a warm physical session still restarts once when readiness preflight fails before send', async () => {
  const warmSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'ready',
  });
  const freshSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8101,
    state: 'starting',
  });
  mockEnsureRunnerSession.mockResolvedValueOnce(warmSession).mockResolvedValueOnce(freshSession);
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'fetch failed', {
        runnerReadinessPreflightFailed: true,
      }),
    )
    .mockResolvedValueOnce({ message: 'tapped' });

  const result = await runAppleRunnerCommand(IOS_DEVICE, { command: 'tap', x: 120, y: 240 });

  assert.deepEqual(result, { message: 'tapped' });
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
});

test('a failed physical relaunch prewarm does not trigger another runner start for targetReset or the initial snapshot in the same request', async () => {
  const coldSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'starting',
  });
  const earlyExit = new AppError(
    'COMMAND_FAILED',
    'Runner exited before accepting connections (exitCode=65)',
    { runnerConnectFailureReason: 'xcodebuild_exited_early' },
  );
  mockEnsureRunnerSession.mockResolvedValueOnce(coldSession);
  mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(earlyExit);

  await prewarmIosRunnerSession(IOS_DEVICE, {
    requestId: 'req-open-relaunch',
    propagateError: false,
  });
  await notifyIosRunnerAppRelaunched(IOS_DEVICE, { requestId: 'req-open-relaunch' });

  await assert.rejects(
    () =>
      runAppleRunnerCommand(
        IOS_DEVICE,
        { command: 'snapshot', interactiveOnly: true },
        { requestId: 'req-open-relaunch' },
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, earlyExit.message);
      assert.equal(error.details?.runnerConnectFailureReason, 'xcodebuild_exited_early');
      return true;
    },
  );

  assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
  assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);

  const nextSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8101,
    state: 'starting',
  });
  mockEnsureRunnerSession.mockResolvedValueOnce(nextSession);
  mockExecuteRunnerCommandWithSession.mockResolvedValueOnce({ nodes: [] });

  const recovered = await runAppleRunnerCommand(
    IOS_DEVICE,
    { command: 'snapshot', interactiveOnly: true },
    { requestId: 'req-next-request' },
  );
  assert.deepEqual(recovered, { nodes: [] });
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
});

test('a read-only command that exhausts its cold physical startup does not resend into a second runner start', async () => {
  const coldSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 8100,
    state: 'starting',
  });
  const firstError = runnerConnectFailure('runner_connect_refused');
  mockEnsureRunnerSession.mockResolvedValueOnce(coldSession);
  mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(firstError);

  await assert.rejects(
    () =>
      runAppleRunnerCommand(
        IOS_DEVICE,
        { command: 'snapshot', interactiveOnly: true },
        { requestId: 'req-cold-snapshot' },
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, firstError.message);
      return true;
    },
  );

  assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
  assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);
});

test('a later step of the request does not turn an uncertain physical tap into "not dispatched"', async () => {
  mockEnsureRunnerSession.mockResolvedValueOnce(
    makeRunnerSession({ device: IOS_DEVICE, port: 8100, state: 'starting' }),
  );
  const firstError = runnerConnectFailure('runner_connect_refused', undefined, {
    dispatched: 'unknown',
  });
  mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(firstError);
  const options = { requestId: 'req-uncertain-tap' };

  await assert.rejects(
    () => runAppleRunnerCommand(IOS_DEVICE, { command: 'tap', x: 120, y: 240 }, options),
    firstError,
  );
  await assert.rejects(
    () => runAppleRunnerCommand(IOS_DEVICE, { command: 'snapshot' }, options),
    firstError,
  );

  assert.equal(firstError.details?.dispatched, 'unknown');
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
});

for (const { cause, remainingMs } of [
  { cause: 'user cancellation', remainingMs: 10_000 },
  { cause: 'request deadline', remainingMs: 0 },
]) {
  test(`a ${cause} during the teardown of a failed physical start keeps its own meaning`, async () => {
    const requestId = 'req-physical-teardown';
    const firstError = runnerConnectFailure('runner_connect_refused');
    let canceled = false;
    appleRunnerTestHost.update({
      isRequestCanceled: () => canceled,
      getRequestDeadlineMs: () => Date.now() + remainingMs,
    });
    mockEnsureRunnerSession.mockResolvedValueOnce(
      makeRunnerSession({ device: IOS_DEVICE, port: 8100, state: 'starting' }),
    );
    mockExecuteRunnerCommandWithSession.mockRejectedValueOnce(firstError);
    mockInvalidateRunnerSession.mockImplementationOnce(async () => {
      canceled = true;
    });

    const error = await runAppleRunnerCommand(
      IOS_DEVICE,
      { command: 'snapshot' },
      { requestId },
    ).catch((error: unknown) => error);

    if (remainingMs > 0) assert.equal(isRequestCanceledError(error), true);
    else assert.equal(error, firstError);
    assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
  });
}

test('a simulator restart that ran out of time does not block a later start in the same request', async () => {
  const requestId = 'req-replay-without-deadline';
  mockEnsureRunnerSession
    .mockResolvedValueOnce(makeRunnerSession({ port: 8100, state: 'starting' }))
    .mockResolvedValueOnce(
      makeRunnerSession({
        port: 8101,
        state: 'starting',
        launchDeadline: Deadline.fromTimeoutMs(0),
      }),
    )
    .mockResolvedValueOnce(makeRunnerSession({ port: 8102, state: 'starting' }));
  const firstError = runnerConnectFailure('runner_connect_refused', undefined, {
    dispatched: 'no',
  });
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(firstError)
    .mockResolvedValueOnce({ uptimeMs: 42 });

  await assert.rejects(
    () => runAppleRunnerCommand(IOS_SIMULATOR, { command: 'tap', x: 1, y: 2 }, { requestId }),
    firstError,
  );
  await prewarmIosRunnerSession(IOS_SIMULATOR, { requestId, propagateError: true });

  assert.equal(mockEnsureRunnerSession.mock.calls.length, 3);
});

test('a new request that reuses the ID of a failed one starts its own runner', async () => {
  const options = { requestId: 'req-reused' };
  let signal = new AbortController().signal;
  appleRunnerTestHost.update({ getRequestSignal: () => signal });
  mockEnsureRunnerSession.mockImplementation(async () =>
    makeRunnerSession({ device: IOS_DEVICE, port: 8100, state: 'starting' }),
  );
  const firstError = runnerConnectFailure('runner_connect_refused');
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(firstError)
    .mockResolvedValueOnce({ nodes: [] });

  await assert.rejects(
    () => runAppleRunnerCommand(IOS_DEVICE, { command: 'snapshot' }, options),
    firstError,
  );
  signal = new AbortController().signal;

  assert.deepEqual(await runAppleRunnerCommand(IOS_DEVICE, { command: 'snapshot' }, options), {
    nodes: [],
  });
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
});

test('a physical-device listener EADDRINUSE early exit restarts once instead of short-circuiting as exhausted startup', async () => {
  const collidedSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 54277,
    state: 'starting',
  });
  const freshSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 54278,
    state: 'starting',
  });
  const portInUseError = runnerConnectFailure(
    'xcodebuild_exited_early',
    'Runner did not accept connection (xcodebuild exited early): runner listener port 54277 is already in use',
    {
      reason: 'runner_listener_port_in_use',
      dispatched: 'no',
      port: 54277,
    },
  );

  mockEnsureRunnerSession
    .mockResolvedValueOnce(collidedSession)
    .mockResolvedValueOnce(freshSession);
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(portInUseError)
    .mockResolvedValueOnce({ nodes: [] });

  const requestDeadlineMs = Date.now() + 30_000;
  appleRunnerTestHost.update({ getRequestDeadlineMs: () => requestDeadlineMs });

  const result = await runAppleRunnerCommand(
    IOS_DEVICE,
    { command: 'snapshot', interactiveOnly: true },
    { requestId: 'req-physical-eaddrinuse' },
  );

  assert.deepEqual(result, { nodes: [] });
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
  assert.deepEqual(mockInvalidateRunnerSession.mock.calls[0], [
    collidedSession,
    'runner_connect_failed_before_command_send',
  ]);
  assert.equal(mockExecuteRunnerCommandWithSession.mock.calls[1]?.[1], freshSession);
  const restartTimeoutMs = mockEnsureRunnerSession.mock.calls[1]?.[1]?.startupTimeoutMs;
  assert.ok(restartTimeoutMs > 0 && restartTimeoutMs <= 30_000);
});

test('prepareIosRunner on a physical device retries a listener EADDRINUSE early exit without marking the artifact bad', async () => {
  const collidedSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 54277,
    state: 'starting',
    xctestrunPath: '/tmp/restored.xctestrun',
    xctestrunArtifact: makeRunnerArtifact({ xctestrunPath: '/tmp/restored.xctestrun' }),
  });
  const freshSession = makeRunnerSession({
    device: IOS_DEVICE,
    port: 54278,
    state: 'starting',
    xctestrunPath: '/tmp/restored.xctestrun',
    xctestrunArtifact: makeRunnerArtifact({ xctestrunPath: '/tmp/restored.xctestrun' }),
  });
  const portInUseError = runnerConnectFailure(
    'xcodebuild_exited_early',
    'Runner did not accept connection (xcodebuild exited early): runner listener port 54277 is already in use',
    {
      reason: 'runner_listener_port_in_use',
      dispatched: 'no',
      port: 54277,
    },
  );

  mockEnsureRunnerSession
    .mockResolvedValueOnce(collidedSession)
    .mockResolvedValueOnce(freshSession);
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(portInUseError)
    .mockResolvedValueOnce({ currentUptimeMs: 1234 });

  const prepared = await prepareIosRunner(IOS_DEVICE, {
    requestId: 'req-prepare-physical-eaddrinuse',
  });

  assert.deepEqual(prepared.runner, { currentUptimeMs: 1234 });
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
  assert.equal(mockMarkRunnerXctestrunArtifactBadForRun.mock.calls.length, 0);
});
