import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { AgentDeviceRuntime } from '@agent-device/contracts/runtime-contract';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import { AppError } from '@agent-device/kernel/errors';
import { WAIT_REASONS, type ReadinessPhase } from '@agent-device/contracts/wait';
import { createWaitPolling, waitTimeoutError } from './wait-polling.ts';
import { abortWith } from './__tests__/test-utils/abort-with.ts';

test('poll delay is bounded by the remaining wait budget', async () => {
  let currentMs = 0;
  const sleeps: number[] = [];
  const runtime = {
    clock: {
      now: () => currentMs,
      sleep: async (durationMs: number) => {
        sleeps.push(durationMs);
        currentMs += durationMs;
      },
    },
  } as AgentDeviceRuntime;
  const polling = createWaitPolling(runtime, {}, 125, SELECTOR_PIPELINE_POLICIES.wait);

  assert.equal(await polling.sleepUntilNextPoll(), true);
  assert.deepEqual(sleeps, [125]);
  assert.equal(polling.hasTimeRemaining(), false);
});

test('poll delay observes both runtime and command cancellation', async () => {
  for (const authority of ['runtime', 'command'] as const) {
    const runtimeController = new AbortController();
    const commandController = new AbortController();
    const polling = createWaitPolling(
      { signal: runtimeController.signal } as AgentDeviceRuntime,
      { signal: commandController.signal },
      10_000,
      SELECTOR_PIPELINE_POLICIES.wait,
    );
    const sleeping = polling.sleepUntilNextPoll();

    const reason = new Error(`${authority} canceled`);
    (authority === 'runtime' ? runtimeController : commandController).abort(reason);

    await assert.rejects(sleeping, reason);
  }
});

async function capturePastDeadline(
  polling: ReturnType<typeof createWaitPolling>,
  remainingMs: number,
  finishCapture: () => void,
) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let captureSignal: AbortSignal | undefined;
    const pending = polling.capture(async (signal) => {
      captureSignal = signal;
      await new Promise((resolve) => setTimeout(resolve, 120));
      finishCapture();
      return 'late';
    });

    await vi.advanceTimersByTimeAsync(remainingMs - 1);
    assert.equal(captureSignal?.aborted, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(captureSignal?.aborted, true);
    await vi.advanceTimersByTimeAsync(120 - remainingMs);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

test('failure evidence carries every poll on the wait clock with its typed outcome', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  const unreadable = new Error('content verdict');
  const polling = createWaitPolling(runtime, {}, 60, SELECTOR_PIPELINE_POLICIES.wait, {
    isUnreadableError: (error) => error === unreadable,
  });

  await polling.capture(async () => {
    currentMs += 20;
    return 'seen';
  });
  await polling.capture(async () => {
    currentMs += 10;
    throw unreadable;
  });
  const last = await capturePastDeadline(polling, 30, () => {
    currentMs += 40;
  });

  assert.equal(last.timedOut, true);
  const evidence = polling.failureEvidence();
  assert.equal(evidence.captures, 3);
  assert.equal(evidence.readableCaptures, 1);
  assert.deepEqual(evidence.polls, [
    { startedMs: 0, durationMs: 20, outcome: 'readable' },
    { startedMs: 20, durationMs: 10, outcome: 'unreadable' },
    { startedMs: 30, durationMs: 40, outcome: 'deadline' },
  ]);
});

test('a long wait keeps its first polls and its last polls in the failure evidence', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  const polling = createWaitPolling(runtime, {}, 100_000, SELECTOR_PIPELINE_POLICIES.wait);
  for (let index = 0; index < 40; index += 1) {
    await polling.capture(async () => {
      currentMs += 100;
      return index;
    });
  }

  const evidence = polling.failureEvidence();
  assert.equal(evidence.captures, 40);
  assert.equal(evidence.polls.length, 30);
  assert.equal(evidence.polls[0]?.startedMs, 0);
  assert.equal(evidence.polls[4]?.startedMs, 400);
  assert.equal(evidence.polls[5]?.startedMs, 1_500);
  assert.equal(evidence.polls.at(-1)?.startedMs, 3_900);
});

/**
 * #2484 follow-up: an iOS runner draining the abandoned main-thread work of a command that
 * exceeded its execution watchdog refuses every command with a retriable `RUNNER_BUSY`. A `wait`
 * used to surrender its whole budget to that first refusal; it must poll through it instead, and
 * a poll refused this way is its own outcome in the evidence, not a content verdict.
 */
test('a retriable producer refusal is ridden out and named in the poll timeline', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  const busy = new AppError('COMMAND_FAILED', 'runner is still finishing a previous command', {
    runnerErrorCode: 'RUNNER_BUSY',
    retriable: true,
  });
  // `wait absent` replaces the content classification wholesale; the retriable arm is about
  // whether the producer could answer at all, so it must hold under any caller's classification.
  const polling = createWaitPolling(runtime, {}, 10_000, SELECTOR_PIPELINE_POLICIES.wait, {
    isUnreadableError: () => false,
  });

  const refused = await polling.capture(async () => {
    currentMs += 30;
    throw busy;
  });
  assert.equal(refused.timedOut, false);
  assert.equal(refused.value, undefined);
  assert.equal(polling.hasTimeRemaining(), true);

  const recovered = await polling.capture(async () => {
    currentMs += 10;
    return 'seen';
  });
  assert.equal(recovered.timedOut, false);
  assert.equal(recovered.value, 'seen');

  const evidence = polling.failureEvidence();
  assert.equal(evidence.readableCaptures, 1);
  assert.deepEqual(evidence.polls, [
    { startedMs: 0, durationMs: 30, outcome: 'retriable' },
    { startedMs: 30, durationMs: 10, outcome: 'readable' },
  ]);
});

/**
 * The exhaustion case must stay distinguishable from a single immediate refusal — that difference
 * is the whole point of riding the refusal out — so the wait's own timeline has to survive onto the
 * error alongside the producer's code, message and retry details.
 */
test('a wait spent entirely on retriable refusals keeps both the refusal and its poll timeline', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  const busy = new AppError('COMMAND_FAILED', 'runner is still finishing a previous command', {
    runnerErrorCode: 'RUNNER_BUSY',
    retriable: true,
    hint: 'Wait a few seconds and retry.',
  });
  const polling = createWaitPolling(runtime, {}, 10_000, SELECTOR_PIPELINE_POLICIES.wait);

  for (let index = 0; index < 3; index += 1) {
    await polling.capture(async () => {
      currentMs += 100;
      throw busy;
    });
  }

  assert.throws(
    () => waitTimeoutError('wait timed out for text: Jump to form', polling, undefined),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.cause, busy);
      const details = error.details ?? {};
      assert.deepEqual(
        {
          code: error.code,
          message: error.message,
          runnerErrorCode: details.runnerErrorCode,
          retriable: details.retriable,
          hint: details.hint,
          reason: details.reason,
          captures: details.captures,
          readableCaptures: details.readableCaptures,
          waitedMs: details.waitedMs,
          timeoutMs: details.timeoutMs,
          polls: details.polls,
        },
        {
          code: busy.code,
          message: busy.message,
          runnerErrorCode: 'RUNNER_BUSY',
          retriable: true,
          hint: 'Wait a few seconds and retry.',
          reason: 'wait_capture_stalled',
          captures: 3,
          readableCaptures: 0,
          waitedMs: 300,
          timeoutMs: 10_000,
          polls: [
            { startedMs: 0, durationMs: 100, outcome: 'retriable' },
            { startedMs: 100, durationMs: 100, outcome: 'retriable' },
            { startedMs: 200, durationMs: 100, outcome: 'retriable' },
          ],
        },
      );
      return true;
    },
  );
});

test('a content verdict that never became readable is preserved exactly as its producer wrote it', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  const unreadable = new AppError('COMMAND_FAILED', 'capture was unreadable', {
    observation: 'unreadable',
  });
  const polling = createWaitPolling(runtime, {}, 10_000, SELECTOR_PIPELINE_POLICIES.wait, {
    isUnreadableError: (error) => error === unreadable,
  });

  await polling.capture(async () => {
    currentMs += 100;
    throw unreadable;
  });

  assert.throws(
    () => waitTimeoutError('wait timed out', polling, undefined),
    (error: unknown) => error === unreadable,
  );
});

test('a deadline-cancelled poll after only refusals still reports the refusal with its timeline', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  const busy = new AppError('COMMAND_FAILED', 'runner is still finishing a previous command', {
    runnerErrorCode: 'RUNNER_BUSY',
    retriable: true,
  });
  const polling = createWaitPolling(runtime, {}, 60, SELECTOR_PIPELINE_POLICIES.wait);

  await polling.capture(async () => {
    currentMs += 20;
    throw busy;
  });
  const last = await capturePastDeadline(polling, 40, () => {
    currentMs += 40;
  });
  assert.equal(last.timedOut, true);

  assert.throws(
    () => waitTimeoutError('wait timed out', polling, last.timedOut ? last.deadline : undefined),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.runnerErrorCode, 'RUNNER_BUSY');
      assert.equal(error.details?.retriable, true);
      assert.equal(error.details?.readableCaptures, 0);
      assert.equal(error.details?.captures, 2);
      return true;
    },
  );
});

test('runner restart exhaustion stays typed after an earlier readable poll', async () => {
  vi.useFakeTimers();
  try {
    const runtime = {
      clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
    } as AgentDeviceRuntime;
    const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
    await polling.capture(async () => 'readable');
    const restart = new AppError('COMMAND_FAILED', 'request canceled', {
      runnerRestarted: true,
      runnerRestartReason: 'runner_readiness_preflight_failed_before_command_send',
      runnerRestartCommand: 'snapshot',
      runnerRestartCommandId: 'snapshot-1',
    });
    const pending = polling.capture(async (signal) => await abortWith(signal, restart));

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    assert.equal(result.timedOut, true);
    if (!result.timedOut) return;
    assert.equal(result.deadline, 'runner-restart-exhausted');
    const error = waitTimeoutError('wait timed out for text: Ready', polling, result.deadline);
    assert.equal(error.details?.reason, WAIT_REASONS.runnerRestartExhausted.reason);
    assert.equal(error.details?.runnerRestarted, true);
    assert.equal(
      error.details?.runnerRestartReason,
      'runner_readiness_preflight_failed_before_command_send',
    );
    assert.equal(error.details?.readableCaptures, 1);
    assert.equal(error.details?.captureStalled, undefined);
  } finally {
    vi.useRealTimers();
  }
});

test('runner restart exhaustion reports typed evidence without a readable poll', async () => {
  vi.useFakeTimers();
  try {
    const runtime = {
      clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
    } as AgentDeviceRuntime;
    const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
    const restart = new AppError('COMMAND_FAILED', 'request canceled', {
      runnerRestarted: true,
      runnerRestartReason: 'runner_readiness_preflight_failed_before_command_send',
      runnerRestartCommand: 'snapshot',
      runnerRestartCommandId: 'snapshot-1',
    });
    const pending = polling.capture(async (signal) => await abortWith(signal, restart));

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    assert.equal(result.timedOut, true);
    if (!result.timedOut) return;
    assert.equal(result.deadline, 'runner-restart-exhausted');
    const error = waitTimeoutError('wait timed out for text: Ready', polling, result.deadline);
    assert.equal(error.details?.reason, WAIT_REASONS.runnerRestartExhausted.reason);
    assert.equal(error.details?.runnerRestarted, true);
    assert.equal(error.details?.readableCaptures, 0);
    assert.equal(error.details?.captureStalled, undefined);
  } finally {
    vi.useRealTimers();
  }
});

test.each(['runner-start', 'target-discovery'] as const)(
  'readiness exhaustion preserves the %s phase',
  async (phase: ReadinessPhase) => {
    vi.useFakeTimers();
    try {
      const runtime = {
        clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
      } as AgentDeviceRuntime;
      const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
      const readiness = new AppError('COMMAND_FAILED', 'request canceled', {
        readinessPhase: phase,
      });
      const pending = polling.capture(async (signal) => await abortWith(signal, readiness));

      await vi.advanceTimersByTimeAsync(10);
      const result = await pending;

      assert.equal(result.timedOut, true);
      if (!result.timedOut) return;
      assert.equal(result.deadline, 'readiness-exhausted');
      const error = waitTimeoutError('wait timed out for text: Ready', polling, result.deadline);
      assert.equal(error.details?.reason, WAIT_REASONS.readinessExhausted.reason);
      assert.equal(error.details?.readinessPhase, phase);
      assert.equal(error.details?.readableCaptures, 0);
      assert.equal(error.details?.captureStalled, undefined);
    } finally {
      vi.useRealTimers();
    }
  },
);

test('a steady-state cancelled poll after a readable capture is deadline-exceeded', async () => {
  vi.useFakeTimers();
  try {
    const runtime = {
      clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
    } as AgentDeviceRuntime;
    const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
    await polling.capture(async () => 'readable');
    const cancellation = new AppError('COMMAND_FAILED', 'request canceled');
    const pending = polling.capture(async (signal) => await abortWith(signal, cancellation));

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    assert.equal(result.timedOut, true);
    if (!result.timedOut) return;
    assert.equal(result.deadline, 'capture-truncated');
    const error = waitTimeoutError('wait timed out for text: Ready', polling, result.deadline);
    assert.equal(error.details?.reason, WAIT_REASONS.deadlineExceeded.reason);
    assert.equal(error.details?.readableCaptures, 1);
    assert.equal(error.details?.readinessPhase, undefined);
  } finally {
    vi.useRealTimers();
  }
});

test('an earlier retriable refusal outranks readiness work on the final poll', async () => {
  vi.useFakeTimers();
  try {
    const runtime = {
      clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
    } as AgentDeviceRuntime;
    const refusal = new AppError('COMMAND_FAILED', 'app is not running', {
      runnerErrorCode: 'APP_NOT_RUNNING',
      retriable: true,
    });
    const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
    await polling.capture(async () => {
      throw refusal;
    });
    const readiness = new AppError('COMMAND_FAILED', 'request canceled', {
      readinessPhase: 'target-discovery',
    });
    const pending = polling.capture(async (signal) => await abortWith(signal, readiness));

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    assert.equal(result.timedOut, true);
    if (!result.timedOut) return;
    assert.throws(
      () => waitTimeoutError('wait timed out for text: Ready', polling, result.deadline),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.message, 'app is not running');
        assert.equal(error.details?.runnerErrorCode, 'APP_NOT_RUNNING');
        assert.equal(error.details?.readinessPhase, 'target-discovery');
        const polls = error.details?.polls as Array<{ outcome: string }> | undefined;
        assert.deepEqual(
          polls?.map((poll) => poll.outcome),
          ['retriable', 'readiness'],
        );
        return true;
      },
    );
  } finally {
    vi.useRealTimers();
  }
});

test('a capture that never becomes readable reports capture-stalled', async () => {
  vi.useFakeTimers();
  try {
    const runtime = {
      clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
    } as AgentDeviceRuntime;
    const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
    const cancellation = new AppError('COMMAND_FAILED', 'request canceled');
    const pending = polling.capture(async (signal) => await abortWith(signal, cancellation));

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    assert.equal(result.timedOut, true);
    if (!result.timedOut) return;
    assert.equal(result.deadline, 'capture-stalled');
    const error = waitTimeoutError('wait timed out for text: Ready', polling, result.deadline);
    assert.equal(error.details?.reason, WAIT_REASONS.captureStalled.reason);
    assert.equal(error.details?.captureStalled, true);
    assert.equal(error.details?.readableCaptures, 0);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * #4789 step 1 regression: a capture that answers after the cutoff, before the deadline timer's
 * callback has run, is still a timeout. The wait clock decides, not which callback the harness ran
 * first: the cutoff passes while the timer's callback is still queued, and the capture answers in
 * that window. A late observation is also not evidence for this wait — `wait absent` decides
 * absent from readable captures, and this caller never receives the observation.
 */
test('a capture that answers after the cutoff is a timeout and not a readable capture', async () => {
  vi.useFakeTimers();
  try {
    let currentMs = 0;
    const runtime = {
      clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
    } as unknown as AgentDeviceRuntime;
    const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);
    await polling.capture(async () => 'readable');

    let settleLateCapture!: (value: string) => void;
    const lateAnswer = new Promise<string>((resolve) => {
      settleLateCapture = resolve;
    });
    const pending = polling.capture(async () => await lateAnswer);

    // The budget runs out while this capture is in flight, and its answer arrives before the
    // deadline timer's callback gets a turn.
    currentMs = 50;
    settleLateCapture('late observation');

    const late = await pending;
    assert.equal(late.timedOut, true);
    if (!late.timedOut) return;
    // Nothing was cut off mid-capture, so the wait ends on what its earlier capture established:
    // the target was absent. The late answer is not counted.
    assert.equal(late.deadline, undefined);
    const error = waitTimeoutError('wait timed out for text: Ready', polling, late.deadline);
    assert.equal(error.details?.reason, WAIT_REASONS.targetAbsent.reason);
    assert.equal(error.details?.readableCaptures, 1);
    assert.equal(error.details?.captureTruncated, undefined);
  } finally {
    vi.useRealTimers();
  }
});

test('a first capture that answers after the cutoff leaves the wait with no readable capture', async () => {
  let currentMs = 0;
  const runtime = {
    clock: { now: () => currentMs, sleep: async (_durationMs: number) => {} },
  } as unknown as AgentDeviceRuntime;
  const polling = createWaitPolling(runtime, {}, 10, SELECTOR_PIPELINE_POLICIES.wait);

  const late = await polling.capture(async () => {
    currentMs = 50;
    return 'late observation';
  });

  assert.equal(late.timedOut, true);
  if (!late.timedOut) return;
  assert.equal(late.deadline, undefined);
  const error = waitTimeoutError('wait timed out for text: Ready', polling, late.deadline);
  assert.equal(error.details?.reason, WAIT_REASONS.captureStalled.reason);
  assert.equal(error.details?.readableCaptures, 0);
});

test('a non-retriable producer failure still ends the wait at its first poll', async () => {
  const runtime = {
    clock: { now: () => 0, sleep: async (_durationMs: number) => {} },
  } as AgentDeviceRuntime;
  // RUNNER_WEDGED: past the wedge threshold the runner cannot recover on its own, so polling it
  // again would only spend the budget on a failure the daemon has to cure with a restart.
  const wedged = new AppError('RUNNER_WEDGED', 'the runner main thread is wedged');
  const polling = createWaitPolling(runtime, {}, 10_000, SELECTOR_PIPELINE_POLICIES.wait);

  await assert.rejects(
    polling.capture(async () => {
      throw wedged;
    }),
    wedged,
  );
});
