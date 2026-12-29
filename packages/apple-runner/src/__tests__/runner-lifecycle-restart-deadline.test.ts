import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import { withRequestDeadline } from '@agent-device/test-kit';
import { Deadline } from '../host.ts';
import { appleRunnerTestHost } from '../test-host.ts';
import { IOS_SIMULATOR } from './device-fixtures.ts';
import { makeRunnerSession } from './runner-session-fixtures.ts';

const {
  mockEnsureRunnerSession,
  mockExecuteRunnerCommandWithSession,
  mockReadRunnerSessionLiveness,
  mockInvalidateRunnerSession,
} = vi.hoisted(() => ({
  mockEnsureRunnerSession: vi.fn(),
  mockExecuteRunnerCommandWithSession: vi.fn(),
  mockReadRunnerSessionLiveness: vi.fn(),
  mockInvalidateRunnerSession: vi.fn(),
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

import { runAppleRunnerCommand } from '../index.ts';
import '../runner-exchange.ts';
import { resetRunnerRecycleLedgerForTests } from '../runner-recycle-ledger.ts';

const NORMAL_REQUEST_DEADLINE_MS = 60_000;

function admitNormalRequest(requestId: string, readOnly: boolean): number {
  const deadlineMs = Date.now() + NORMAL_REQUEST_DEADLINE_MS;
  appleRunnerTestHost.update({
    emitDiagnostic: vi.fn(),
    getRequestDeadlineMs: (id) => (id === requestId ? deadlineMs : undefined),
    getRequestReadOnlyDeadlineMs: (id) => (id === requestId && readOnly ? deadlineMs : undefined),
  });
  return deadlineMs;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

type Scenario = {
  name: string;
  requestId: string;
  readOnly: boolean;
  useRealDeadline?: true;
  run: (requestId: string) => Promise<void>;
};

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'connect failure whose restart exhausts the remaining 60 s budget returns the first error',
    requestId: 'req-restart-connect-failure',
    readOnly: false,
    run: async (requestId) => {
      const firstCause = new Error('connect ECONNREFUSED 127.0.0.1:8100');
      const firstError = new AppError(
        'COMMAND_FAILED',
        'Runner did not accept connection',
        {
          reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
          runnerConnectFailureReason: 'runner_connect_refused',
          dispatched: 'no',
        },
        firstCause,
      );
      mockEnsureRunnerSession
        .mockImplementationOnce(async () => {
          await sleep(10_000);
          return makeRunnerSession({ port: 8100, state: 'starting' });
        })
        .mockImplementationOnce(async (_device, options) => {
          assert.equal(options?.startupTimeoutMs, 5_000);
          await sleep(options.startupTimeoutMs);
          throw new AppError(
            'COMMAND_FAILED',
            'Apple runner start exceeded its startup timeout of 5000ms',
            { reason: 'runner_start_budget_exhausted', timeoutMs: 5_000, retriable: true },
          );
        });
      mockExecuteRunnerCommandWithSession.mockImplementationOnce(async () => {
        await sleep(45_000);
        throw firstError;
      });

      const settled = runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'tap', x: 120, y: 240 },
        { requestId },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(NORMAL_REQUEST_DEADLINE_MS);
      const error = await settled;

      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Runner did not accept connection');
      assert.equal(error.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
      assert.equal(error.details?.runnerConnectFailureReason, 'runner_connect_refused');
      assert.equal(error.details?.dispatched, 'no');
      assert.equal(error.cause, firstCause);
      assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
      assert.equal(mockEnsureRunnerSession.mock.calls[1]?.[1]?.startupTimeoutMs, 5_000);
      assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);
    },
  },
  {
    name: 'preflight failure with no remaining 60 s time skips restart and returns dispatched no',
    requestId: 'req-restart-preflight-failure',
    readOnly: false,
    run: async (requestId) => {
      const preflightError = new AppError('COMMAND_FAILED', 'Runner readiness refused', {
        runnerReadinessPreflightFailed: true,
        dispatched: 'unknown',
      });
      mockEnsureRunnerSession.mockResolvedValueOnce(
        makeRunnerSession({ port: 8100, state: 'ready' }),
      );
      mockExecuteRunnerCommandWithSession.mockImplementationOnce(async () => {
        await sleep(NORMAL_REQUEST_DEADLINE_MS);
        throw preflightError;
      });

      const settled = runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'tap', x: 120, y: 240 },
        { requestId },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(NORMAL_REQUEST_DEADLINE_MS);
      const error = await settled;

      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Runner readiness refused');
      assert.equal(error.details?.runnerReadinessPreflightFailed, true);
      assert.equal(error.details?.dispatched, 'no');
      assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
      assert.equal(mockInvalidateRunnerSession.mock.calls.length, 0);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);
    },
  },
  {
    name: 'read-only snapshot stops retrying through the restart ledger when restart readiness exhausts the 60 s budget',
    requestId: 'req-restart-readonly-snapshot',
    readOnly: true,
    run: async (requestId) => {
      const firstCause = new Error('connect ECONNREFUSED 127.0.0.1:8100');
      const firstError = new AppError(
        'COMMAND_FAILED',
        'Runner did not accept connection',
        {
          reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
          runnerConnectFailureReason: 'runner_connect_refused',
          dispatched: 'no',
        },
        firstCause,
      );
      const secondError = new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
        reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
        runnerConnectFailureReason: 'runner_connect_refused',
        dispatched: 'no',
      });
      mockEnsureRunnerSession
        .mockImplementationOnce(async () => {
          await sleep(7_000);
          return makeRunnerSession({ port: 8100, state: 'starting' });
        })
        .mockImplementationOnce(async (_device, options) => {
          assert.equal(options?.startupTimeoutMs, 8_000);
          await sleep(3_000);
          return makeRunnerSession({
            port: 8101,
            state: 'starting',
            launchDeadline: Deadline.fromTimeoutMs(5_000),
          });
        });
      mockExecuteRunnerCommandWithSession
        .mockImplementationOnce(async () => {
          await sleep(45_000);
          throw firstError;
        })
        .mockImplementationOnce(async (_device, _session, _command, _logPath, timeoutMs) => {
          assert.equal(timeoutMs, 5_000);
          await sleep(timeoutMs);
          throw secondError;
        });

      const settled = runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'snapshot' },
        { requestId },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(NORMAL_REQUEST_DEADLINE_MS);
      const error = await settled;

      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Runner did not accept connection');
      assert.equal(error.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
      assert.equal(error.details?.runnerConnectFailureReason, 'runner_connect_refused');
      assert.equal(error.details?.dispatched, 'no');
      assert.equal(error.cause, firstCause);
      assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
      assert.equal(mockEnsureRunnerSession.mock.calls[1]?.[1]?.startupTimeoutMs, 8_000);
      assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls[1]?.[4], 5_000);
    },
  },
  {
    name: 'read-only snapshot cancelled at the real 60 s request deadline preserves the first error',
    requestId: 'req-restart-real-deadline-cancel',
    readOnly: true,
    useRealDeadline: true,
    run: async (requestId) => {
      const firstCause = new Error('connect ECONNREFUSED 127.0.0.1:8100');
      const firstError = new AppError(
        'COMMAND_FAILED',
        'Runner did not accept connection',
        {
          reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
          runnerConnectFailureReason: 'runner_connect_refused',
          dispatched: 'no',
        },
        firstCause,
      );
      mockEnsureRunnerSession
        .mockImplementationOnce(async () => {
          await sleep(7_000);
          return makeRunnerSession({ port: 8100, state: 'starting' });
        })
        .mockImplementationOnce(async (_device, options) => {
          assert.equal(options?.startupTimeoutMs, 8_000);
          await sleep(3_000);
          return makeRunnerSession({
            port: 8101,
            state: 'starting',
            // Longer than the 5 s left on the request so the real request deadline aborts first.
            launchDeadline: Deadline.fromTimeoutMs(6_000),
          });
        });
      mockExecuteRunnerCommandWithSession
        .mockImplementationOnce(async () => {
          await sleep(45_000);
          throw firstError;
        })
        .mockImplementationOnce(
          async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
            assert.ok(signal instanceof AbortSignal);
            return await rejectOnAbort(signal);
          },
        );

      let commandError: unknown;
      const deadlineError = withRequestDeadline(requestId, NORMAL_REQUEST_DEADLINE_MS, async () => {
        try {
          await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'snapshot' }, { requestId });
        } catch (error) {
          commandError = error;
          throw error;
        }
        return { ok: true, data: {} };
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(NORMAL_REQUEST_DEADLINE_MS);
      const settled = await deadlineError;

      assert.equal(commandError, firstError);
      assert.ok(settled instanceof AppError);
      assert.equal(settled.details?.reason, 'daemon_request_timeout');
      assert.equal(settled.details?.causeReason, 'IOS_RUNNER_CONNECT_TIMEOUT');
      assert.equal(settled.details?.runnerConnectFailureReason, 'runner_connect_refused');
      assert.equal(settled.details?.dispatched, 'no');
      assert.equal(settled.cause, firstError);
      assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
      assert.equal(mockEnsureRunnerSession.mock.calls[1]?.[1]?.startupTimeoutMs, 8_000);
      assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
    },
  },
  {
    name: 'user cancellation before the 60 s deadline stays a cancellation',
    requestId: 'req-restart-user-cancel',
    readOnly: false,
    run: async (requestId) => {
      const controller = new AbortController();
      let canceled = false;
      appleRunnerTestHost.update({
        getRequestSignal: (id) => (id === requestId ? controller.signal : undefined),
        isRequestCanceled: (id) => id === requestId && canceled,
      });
      const firstError = new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
        reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
        runnerConnectFailureReason: 'runner_connect_refused',
        dispatched: 'no',
      });
      mockEnsureRunnerSession
        .mockResolvedValueOnce(makeRunnerSession({ port: 8100, state: 'ready' }))
        .mockImplementationOnce(async (_device, options) => {
          assert.equal(options?.startupTimeoutMs, 40_000);
          await sleep(5_000);
          return makeRunnerSession({
            port: 8101,
            state: 'starting',
            launchDeadline: Deadline.fromTimeoutMs(35_000),
          });
        });
      mockExecuteRunnerCommandWithSession
        .mockImplementationOnce(async () => {
          await sleep(20_000);
          throw firstError;
        })
        .mockImplementationOnce(
          async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
            assert.ok(signal instanceof AbortSignal);
            return await rejectOnAbort(signal);
          },
        );

      const cancelTimer = setTimeout(() => {
        canceled = true;
        controller.abort(createRequestCanceledError());
      }, 30_000);
      const settled = runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'tap', x: 120, y: 240 },
        { requestId },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      clearTimeout(cancelTimer);
      const error = await settled;

      assert.equal(isRequestCanceledError(error), true);
      assert.notEqual(error, firstError);
      assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
      assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
    },
  },
  {
    name: 'a fatal tap reply at the deadline stays dispatched unknown after the runner stops',
    requestId: 'req-restart-fatal-reply',
    readOnly: false,
    run: async (requestId) => {
      const restarted = makeRunnerSession({ port: 8101, state: 'starting' });
      mockEnsureRunnerSession
        .mockResolvedValueOnce(makeRunnerSession({ port: 8100, state: 'starting' }))
        .mockResolvedValueOnce(restarted);
      mockExecuteRunnerCommandWithSession
        .mockRejectedValueOnce(
          new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
            reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
            runnerConnectFailureReason: 'runner_connect_refused',
            dispatched: 'no',
          }),
        )
        .mockImplementationOnce(async () => {
          restarted.state = 'ready';
          await sleep(NORMAL_REQUEST_DEADLINE_MS);
          restarted.state = 'stopped';
          throw new AppError('XCTEST_RECORDED_FAILURE', 'Tap failed', {
            runner: { uptimeMs: 42 },
            dispatched: 'unknown',
          });
        });

      const settled = runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'tap', x: 120, y: 240 },
        { requestId },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(NORMAL_REQUEST_DEADLINE_MS);
      const error = await settled;

      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'XCTEST_RECORDED_FAILURE');
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
    },
  },
  {
    name: 'restart goes ahead with the remaining 40 s of a 60 s request and recovers',
    requestId: 'req-restart-goes-ahead',
    readOnly: false,
    run: async (requestId) => {
      const secondSession = makeRunnerSession({ port: 8101, state: 'starting' });
      const firstError = new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
        reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
        runnerConnectFailureReason: 'runner_connect_refused',
        dispatched: 'no',
      });
      mockEnsureRunnerSession
        .mockResolvedValueOnce(makeRunnerSession({ port: 8100, state: 'ready' }))
        .mockImplementationOnce(async (_device, options) => {
          assert.equal(options?.startupTimeoutMs, 40_000);
          await sleep(5_000);
          secondSession.launchDeadline = Deadline.fromTimeoutMs(35_000);
          return secondSession;
        });
      mockExecuteRunnerCommandWithSession
        .mockImplementationOnce(async () => {
          await sleep(20_000);
          throw firstError;
        })
        .mockImplementationOnce(async (_device, session, _command, _logPath, timeoutMs) => {
          assert.equal(session, secondSession);
          assert.equal(timeoutMs, 35_000);
          await sleep(20_000);
          return { message: 'tapped' };
        });

      const settled = runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'tap', x: 120, y: 240 },
        { requestId },
      );
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await settled;

      assert.deepEqual(result, { message: 'tapped' });
      assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
      assert.equal(mockEnsureRunnerSession.mock.calls[1]?.[1]?.startupTimeoutMs, 40_000);
      assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls[1]?.[1], secondSession);
      assert.equal(mockExecuteRunnerCommandWithSession.mock.calls[1]?.[4], 35_000);
    },
  },
];

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  resetRunnerRecycleLedgerForTests();
  mockReadRunnerSessionLiveness.mockReturnValue(null);
  mockInvalidateRunnerSession.mockResolvedValue(undefined);
});

for (const scenario of SCENARIOS) {
  test(scenario.name, async () => {
    vi.useFakeTimers();
    try {
      if (scenario.useRealDeadline) {
        appleRunnerTestHost.update({ emitDiagnostic: vi.fn() });
      } else {
        admitNormalRequest(scenario.requestId, scenario.readOnly);
      }
      await scenario.run(scenario.requestId);
    } finally {
      vi.useRealTimers();
    }
  });
}
