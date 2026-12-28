import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { withRequestDeadline } from '@agent-device/test-kit';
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
import { RUNNER_STARTUP_TIMEOUT_MS } from '../runner-startup-transport.ts';

const REQUEST_DEADLINE_MS = 90_000;
const FIRST_SETUP_MS = 10_000;
const FIRST_CONNECT_FAILURE_MS = 40_000;
const SECOND_SETUP_MS = 10_000;

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  resetRunnerRecycleLedgerForTests();
  mockReadRunnerSessionLiveness.mockReturnValue(null);
  mockInvalidateRunnerSession.mockResolvedValue(undefined);
  appleRunnerTestHost.update({
    emitDiagnostic: vi.fn(),
  });
});

test('restart is skipped and the first error is returned when remaining request time is insufficient for another start', async () => {
  vi.useFakeTimers();
  try {
    const requestId = 'req-restart-insufficient-time';
    const firstSession = makeRunnerSession({ port: 8100, state: 'starting' });
    const secondSession = makeRunnerSession({ port: 8101, state: 'starting' });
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
        await sleepWithSignal(FIRST_SETUP_MS, undefined);
        return firstSession;
      })
      .mockImplementationOnce(async () => {
        await sleepWithSignal(SECOND_SETUP_MS, undefined);
        return secondSession;
      });

    mockExecuteRunnerCommandWithSession
      .mockImplementationOnce(async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(FIRST_CONNECT_FAILURE_MS, signal);
        throw firstError;
      })
      .mockImplementationOnce(async (_device, _session, _command, _logPath, timeoutMs, signal) => {
        await sleepWithSignal(timeoutMs, signal);
        return { message: 'tapped' };
      });

    const settled = withRequestDeadline(requestId, REQUEST_DEADLINE_MS, async () => {
      await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'tap', x: 120, y: 240 }, { requestId });
      return { ok: true };
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS + 10_000);
    const error = await settled;

    assert.ok(error instanceof AppError);
    assert.notEqual(
      error.details?.reason,
      'daemon_request_timeout',
      'request must fail with the first error instead of timing out inside a second start',
    );
    assert.equal(error.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
    assert.equal(error.details?.runnerConnectFailureReason, 'runner_connect_refused');
    assert.equal(error.message, 'Runner did not accept connection');
    assert.ok(
      error.cause === firstCause || error.cause === firstError,
      'must preserve the first failure cause',
    );
    assert.equal(
      mockEnsureRunnerSession.mock.calls.length,
      1,
      'must not start a second runner when insufficient request time remains',
    );
    assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('restart is skipped at the exact RUNNER_STARTUP_TIMEOUT_MS boundary', async () => {
  vi.useFakeTimers();
  try {
    const requestId = 'req-restart-exact-boundary';
    const firstSession = makeRunnerSession({ port: 8100, state: 'starting' });
    const firstError = new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
      reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
      runnerConnectFailureReason: 'runner_connect_refused',
      dispatched: 'no',
    });

    mockEnsureRunnerSession.mockImplementationOnce(async () => {
      await sleepWithSignal(10_000, undefined);
      return firstSession;
    });
    mockExecuteRunnerCommandWithSession.mockImplementationOnce(
      async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(REQUEST_DEADLINE_MS - RUNNER_STARTUP_TIMEOUT_MS - 10_000, signal);
        throw firstError;
      },
    );

    const settled = withRequestDeadline(requestId, REQUEST_DEADLINE_MS, async () => {
      await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'tap', x: 120, y: 240 }, { requestId });
      return { ok: true };
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS);
    const error = await settled;

    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
    assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
    assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);
    assert.equal(mockInvalidateRunnerSession.mock.calls.length, 0);
  } finally {
    vi.useRealTimers();
  }
});

test('restart proceeds when remaining request time exceeds RUNNER_STARTUP_TIMEOUT_MS', async () => {
  vi.useFakeTimers();
  try {
    const requestId = 'req-restart-sufficient-time';
    const firstSession = makeRunnerSession({ port: 8100, state: 'starting' });
    const secondSession = makeRunnerSession({ port: 8101, state: 'starting' });
    const firstError = new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
      reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
      runnerConnectFailureReason: 'runner_connect_refused',
      dispatched: 'no',
    });

    mockEnsureRunnerSession
      .mockImplementationOnce(async () => {
        await sleepWithSignal(10_000, undefined);
        return firstSession;
      })
      .mockImplementationOnce(async () => {
        await sleepWithSignal(5_000, undefined);
        return secondSession;
      });

    mockExecuteRunnerCommandWithSession
      .mockImplementationOnce(async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(20_000, signal);
        throw firstError;
      })
      .mockImplementationOnce(async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(2_000, signal);
        return { message: 'tapped' };
      });

    const settled = withRequestDeadline(requestId, REQUEST_DEADLINE_MS, async () => {
      const data = await runAppleRunnerCommand(
        IOS_SIMULATOR,
        { command: 'tap', x: 120, y: 240 },
        { requestId },
      );
      return { ok: true, data };
    });

    await vi.advanceTimersByTimeAsync(40_000);
    const result = await settled;

    assert.deepEqual(result, { ok: true, data: { message: 'tapped' } });
    assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
    assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
    assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
    assert.equal(mockExecuteRunnerCommandWithSession.mock.calls[1]?.[1], secondSession);
  } finally {
    vi.useRealTimers();
  }
});

test('readiness-preflight caller also skips restart and preserves first error when insufficient time remains', async () => {
  vi.useFakeTimers();
  try {
    const requestId = 'req-restart-preflight-insufficient-time';
    const staleSession = makeRunnerSession({ port: 8100, state: 'ready' });
    const preflightError = new AppError('COMMAND_FAILED', 'Runner readiness refused', {
      runnerReadinessPreflightFailed: true,
    });

    mockEnsureRunnerSession.mockResolvedValueOnce(staleSession);
    mockExecuteRunnerCommandWithSession.mockImplementationOnce(
      async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(50_000, signal);
        throw preflightError;
      },
    );

    const settled = withRequestDeadline(requestId, REQUEST_DEADLINE_MS, async () => {
      await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'tap', x: 120, y: 240 }, { requestId });
      return { ok: true };
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS);
    const error = await settled;

    assert.ok(error instanceof AppError);
    assert.equal(error.message, 'Runner readiness refused');
    assert.equal(error.details?.runnerReadinessPreflightFailed, true);
    assert.equal(error.details?.dispatched, 'no');
    assert.notEqual(error.details?.reason, 'daemon_request_timeout');
    assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
    assert.equal(mockInvalidateRunnerSession.mock.calls.length, 0);
  } finally {
    vi.useRealTimers();
  }
});

test('read-only command skips restart and does not retry when remaining request time is insufficient', async () => {
  vi.useFakeTimers();
  try {
    const requestId = 'req-restart-readonly-insufficient-time';
    const firstSession = makeRunnerSession({ port: 8100, state: 'starting' });
    const secondSession = makeRunnerSession({ port: 8101, state: 'starting' });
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
        await sleepWithSignal(FIRST_SETUP_MS, undefined);
        return firstSession;
      })
      .mockImplementationOnce(async () => {
        await sleepWithSignal(SECOND_SETUP_MS, undefined);
        return secondSession;
      });

    mockExecuteRunnerCommandWithSession
      .mockImplementationOnce(async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(FIRST_CONNECT_FAILURE_MS, signal);
        throw firstError;
      })
      .mockImplementationOnce(async (_device, _session, _command, _logPath, timeoutMs, signal) => {
        await sleepWithSignal(timeoutMs, signal);
        return { nodes: [], truncated: false };
      });

    const settled = withRequestDeadline(requestId, REQUEST_DEADLINE_MS, async () => {
      await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'snapshot' }, { requestId });
      return { ok: true };
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS + 10_000);
    const error = await settled;

    assert.ok(error instanceof AppError);
    assert.notEqual(error.details?.reason, 'daemon_request_timeout');
    assert.equal(error.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
    assert.equal(error.details?.runnerConnectFailureReason, 'runner_connect_refused');
    assert.ok(error.cause === firstCause || error.cause === firstError);
    assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
    assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 1);
    assert.equal(mockInvalidateRunnerSession.mock.calls.length, 0);
  } finally {
    vi.useRealTimers();
  }
});

test('readiness-preflight failure carrying dispatched unknown still returns dispatched no when restart is skipped', async () => {
  vi.useFakeTimers();
  try {
    const requestId = 'req-restart-preflight-dispatched-unknown';
    const staleSession = makeRunnerSession({ port: 8100, state: 'ready' });
    const preflightError = new AppError('COMMAND_FAILED', 'Runner readiness refused', {
      runnerReadinessPreflightFailed: true,
      dispatched: 'unknown',
    });

    mockEnsureRunnerSession.mockResolvedValueOnce(staleSession);
    mockExecuteRunnerCommandWithSession.mockImplementationOnce(
      async (_device, _session, _command, _logPath, _timeoutMs, signal) => {
        await sleepWithSignal(50_000, signal);
        throw preflightError;
      },
    );

    const settled = withRequestDeadline(requestId, REQUEST_DEADLINE_MS, async () => {
      await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'tap', x: 120, y: 240 }, { requestId });
      return { ok: true };
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS);
    const error = await settled;

    assert.ok(error instanceof AppError);
    assert.equal(error.details?.dispatched, 'no');
    assert.equal(error.details?.runnerReadinessPreflightFailed, true);
    assert.notEqual(error.details?.reason, 'daemon_request_timeout');
    assert.equal(mockEnsureRunnerSession.mock.calls.length, 1);
    assert.equal(mockInvalidateRunnerSession.mock.calls.length, 0);
  } finally {
    vi.useRealTimers();
  }
});

test('restart proceeds when called without a request deadline', async () => {
  const firstSession = makeRunnerSession({ port: 8100, state: 'starting' });
  const secondSession = makeRunnerSession({ port: 8101, state: 'starting' });
  const firstError = new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
    reason: 'IOS_RUNNER_CONNECT_TIMEOUT',
    runnerConnectFailureReason: 'runner_connect_refused',
    dispatched: 'no',
  });

  mockEnsureRunnerSession.mockResolvedValueOnce(firstSession).mockResolvedValueOnce(secondSession);
  mockExecuteRunnerCommandWithSession
    .mockRejectedValueOnce(firstError)
    .mockResolvedValueOnce({ message: 'tapped' });

  const result = await runAppleRunnerCommand(IOS_SIMULATOR, { command: 'tap', x: 120, y: 240 });

  assert.deepEqual(result, { message: 'tapped' });
  assert.equal(mockEnsureRunnerSession.mock.calls.length, 2);
  assert.equal(mockInvalidateRunnerSession.mock.calls.length, 1);
  assert.equal(mockExecuteRunnerCommandWithSession.mock.calls.length, 2);
  assert.equal(mockExecuteRunnerCommandWithSession.mock.calls[1]?.[1], secondSession);
});
