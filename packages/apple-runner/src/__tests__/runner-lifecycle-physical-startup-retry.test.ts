import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { appleRunnerTestHost } from '../test-host.ts';
import { IOS_DEVICE } from './device-fixtures.ts';
import {
  createTestRequestCancellation,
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
