import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type {
  AgentDeviceBackend,
  BackendCommandContext,
  BackendSnapshotResult,
} from '@agent-device/contracts/backend';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { createAgentDevice } from '../../../runtime.ts';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { createFakeClock } from './__tests__/test-utils/index.ts';
import { AppError } from '@agent-device/kernel/errors';
import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';
import { abortWith } from './__tests__/test-utils/abort-with.ts';

const SELECTOR = 'label="Removed"';

function snapshot(
  label?: string,
  overrides?: Parameters<typeof makeSnapshotState>[1],
): BackendSnapshotResult {
  return {
    snapshot: makeSnapshotState(
      label === undefined
        ? []
        : [{ index: 0, depth: 0, type: 'Button', identifier: 'removed', label }],
      overrides,
    ),
  };
}

function unreadableCapture(): AppError {
  return new AppError('COMMAND_FAILED', 'Android helper returned no readable app content.', {
    androidSnapshotHelperFailureReason: 'empty-helper-output',
  });
}

function absentDevice(
  captures: Array<BackendSnapshotResult | AppError>,
  platform: AgentDeviceBackend['platform'] = 'ios',
) {
  let index = 0;
  return createAgentDevice({
    backend: {
      platform,
      captureSnapshot: async () => {
        const capture = captures[Math.min(index++, captures.length - 1)];
        if (capture instanceof AppError) throw capture;
        return capture!;
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });
}

function cancelledAbsentDevice(params: {
  firstSnapshot?: BackendSnapshotResult;
  cancellation: AppError;
}) {
  let captures = 0;
  const captureSnapshot = vi.fn(async (context: BackendCommandContext) => {
    captures += 1;
    if (captures === 1 && params.firstSnapshot) return params.firstSnapshot;
    const signal = context.signal;
    return await abortWith(signal, params.cancellation);
  });
  const clock = { now: () => 0, sleep: async (_durationMs: number) => {} };
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot,
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
    clock,
  });
  return { device, captureSnapshot };
}

async function waitAbsent(device: ReturnType<typeof createAgentDevice>, timeoutMs = 1000) {
  return await device.selectors.wait({
    session: 'default',
    target: { kind: 'absent', selector: SELECTOR, timeoutMs },
  });
}

test('wait absent text treats a positive native findText hit as present and skips snapshot capture', async () => {
  const captureSnapshot = vi.fn(async () => snapshot());
  const findText = vi
    .fn<NonNullable<AgentDeviceBackend['findText']>>()
    .mockResolvedValueOnce({ found: true })
    .mockResolvedValueOnce({ found: false });
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot,
      findText,
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });

  const result = await device.selectors.wait({
    session: 'default',
    target: { kind: 'absent-text', text: 'Loading', timeoutMs: 1000 },
  });

  assert.equal(result.kind, 'absent');
  assert.equal(findText.mock.calls.length, 2);
  assert.equal(captureSnapshot.mock.calls.length, 1);
});

test('wait absent text retries past an unreadable capture instead of treating undefined as absent', async () => {
  const device = absentDevice([unreadableCapture(), snapshot()], 'android');

  const result = await device.selectors.wait({
    session: 'default',
    target: { kind: 'absent-text', text: 'Loading', timeoutMs: 1000 },
  });

  assert.equal(result.kind, 'absent');
  assert.ok(result.waitedMs > 0);
});

test('wait absent text refuses truncated and sparse captures until a complete capture arrives', async () => {
  const truncated = snapshot(undefined, { truncated: true });
  const sparse = snapshot(undefined, {
    snapshotQuality: {
      state: 'sparse',
      backend: 'tree',
      reason: 'only root visible',
      reasonCode: 'sparse-tree',
    },
  });
  const device = absentDevice([truncated, sparse, snapshot()], 'android');

  const result = await device.selectors.wait({
    session: 'default',
    target: { kind: 'absent-text', text: 'Loading', timeoutMs: 1000 },
  });

  assert.equal(result.kind, 'absent');
  assert.ok(result.waitedMs > 0);
});

test('wait absent text without findText polls until a matching substring disappears', async () => {
  const device = absentDevice([snapshot('Refreshing content'), snapshot()]);

  const result = await device.selectors.wait({
    session: 'default',
    target: { kind: 'absent-text', text: 'Refreshing', timeoutMs: 1000 },
  });

  assert.equal(result.kind, 'absent');
  assert.ok(result.waitedMs >= 300);
});

test('wait absent text times out with target-present evidence when matching text persists', async () => {
  const device = absentDevice([snapshot('Refreshing content')]);

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'absent-text', text: 'Refreshing', timeoutMs: 500 },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, WAIT_REASONS.targetPresent.reason);
      assert.equal(error.details?.text, 'Refreshing');
      assert.equal(error.details?.timeoutMs, 500);
      assert.equal(typeof error.details?.waitedMs, 'number');
      assert.equal(error.details?.readableCaptures, 2);
      return true;
    },
  );
});

test('wait absent succeeds immediately when the selector has zero matches', async () => {
  const result = await waitAbsent(absentDevice([snapshot()]));

  assert.deepEqual(result, { kind: 'absent', waitedMs: 0 });
});

test('web ID-only waits read the page on each poll without capturing a tree', async () => {
  const device = absentDevice([snapshot()], 'web');
  let reads = 0;
  device.backend.readTestIds = async () => (++reads === 1 ? ['loading-spinner'] : []);
  device.backend.captureSnapshot = async () => assert.fail('ID-only checks need no tree');
  const result = await device.selectors.wait({
    target: { kind: 'absent', selector: 'id=loading-spinner', timeoutMs: 1000 },
  });
  assert.equal(result.kind, 'absent');
  assert.equal(reads, 2);
});

test('web wait absent propagates a browser tool failure on the first read', async () => {
  const device = absentDevice([snapshot()], 'web');
  const failure = new AppError('COMMAND_FAILED', 'browser unavailable');
  const read = vi.fn(async () => {
    throw failure;
  });
  device.backend.readTestIds = read;
  await assert.rejects(
    device.selectors.wait({ target: { kind: 'absent', selector: 'id=toast', timeoutMs: 300 } }),
    (error: unknown) => error === failure,
  );
  assert.equal(read.mock.calls.length, 1);
});

test('web compound waits preserve snapshot failures after a successful DOM read', async () => {
  const failure = new AppError('COMMAND_FAILED', 'invalid snapshot');
  const device = absentDevice([failure], 'web');
  device.backend.readTestIds = async () => ['toast'];
  await assert.rejects(
    device.selectors.wait({
      target: { kind: 'absent', selector: 'id=toast label=Saved', timeoutMs: 300 },
    }),
    (error: unknown) => error === failure,
  );
});

test('wait absent polls until a present selector disappears', async () => {
  let captures = 0;
  const device = absentDevice([snapshot('Removed'), snapshot()]);
  const originalCapture = device.backend.captureSnapshot;
  device.backend.captureSnapshot = async (...args) => {
    captures += 1;
    if (!originalCapture) throw new Error('the test device must expose captureSnapshot');
    return await originalCapture(...args);
  };

  const result = await waitAbsent(device, 2000);

  assert.equal(result.kind, 'absent');
  assert.equal(captures, 2);
  assert.equal(result.waitedMs >= 300, true);
});

test('wait absent reports stable first-match evidence when one match remains at the deadline', async () => {
  const device = absentDevice([snapshot('Removed')]);

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'wait_target_present');
    assert.equal(error.details?.timeoutMs, 500);
    assert.equal(typeof error.details?.waitedMs, 'number');
    assert.equal(error.details?.matches, 1);
    assert.deepEqual(error.details?.firstMatch, {
      id: 'removed',
      role: 'button',
      label: 'Removed',
    });
    assert.equal(error.details?.readableCaptures, 2);
    return true;
  });
});

test('wait absent reports the complete match count at the deadline', async () => {
  const device = absentDevice([
    {
      snapshot: makeSnapshotState([
        { index: 0, depth: 0, type: 'Button', identifier: 'one', label: 'Removed' },
        { index: 1, depth: 0, type: 'Button', identifier: 'two', label: 'Removed' },
      ]),
    },
  ]);

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'wait_target_present');
    assert.equal(error.details?.matches, 2);
    assert.equal((error.details?.firstMatch as { id?: string })?.id, 'one');
    assert.equal(error.details?.visibility, undefined);
    return true;
  });
});

test('wait absent rides out sparse and truncated captures without counting them as readable', async () => {
  const sparse = snapshot(undefined, {
    snapshotQuality: {
      state: 'sparse',
      backend: 'private-ax',
      reason: 'sparse tree',
      reasonCode: 'sparse-tree',
    },
  });
  const truncated = snapshot(undefined, { truncated: true });
  const device = absentDevice([sparse, truncated, snapshot()]);

  const result = await waitAbsent(device, 2000);

  assert.equal(result.kind, 'absent');
  assert.equal(result.waitedMs >= 600, true);
});

test('wait absent does not take a miss on a surface still moving after a gesture as absence', async () => {
  const unsettled = {
    snapshot: {
      ...makeSnapshotState([]),
      postGestureOutcome: {
        kind: 'unsettled' as const,
        gesture: { action: 'scroll', positionals: ['down'] },
      },
    },
  };
  const device = absentDevice([unsettled, snapshot('Removed')]);

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'wait_target_present');
    assert.equal(error.details?.readableCaptures, 1);
    return true;
  });
});

test('wait absent excludes sparse and truncated polls from deadline readable-capture evidence', async () => {
  const sparse = snapshot(undefined, {
    snapshotQuality: { state: 'sparse', backend: 'private-ax', reasonCode: 'sparse-tree' },
  });
  const truncated = snapshot(undefined, { truncated: true });
  const device = absentDevice([snapshot('Removed'), sparse, truncated]);

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'wait_target_present');
    assert.equal(error.details?.readableCaptures, 1);
    assert.equal(error.details?.matches, 1);
    return true;
  });
});

test('wait absent rides out Android unreadable content and does not use it as absence', async () => {
  const device = absentDevice([unreadableCapture(), snapshot()], 'android');

  const result = await waitAbsent(device, 2000);

  assert.equal(result.kind, 'absent');
  assert.equal(result.waitedMs >= 300, true);
});

test('wait absent preserves the final typed diagnostic when no valid capture arrives', async () => {
  const sparse = snapshot(undefined, {
    snapshotQuality: { state: 'sparse', backend: 'private-ax', reasonCode: 'sparse-tree' },
  });
  const device = absentDevice([sparse]);

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.observation, 'sparse');
    assert.equal(error.details?.reason, 'predicate_failed');
    assert.equal(error.details?.readableCaptures, undefined);
    return true;
  });
});

test('wait absent preserves a final truncated diagnostic when no valid capture arrives', async () => {
  const device = absentDevice([snapshot(undefined, { truncated: true })]);

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.observation, 'truncated');
    assert.equal(error.details?.reason, 'predicate_failed');
    assert.equal(error.details?.readableCaptures, undefined);
    return true;
  });
});

test('wait absent preserves a final Android unreadable diagnostic when no valid capture arrives', async () => {
  const device = absentDevice([unreadableCapture()], 'android');

  await assert.rejects(waitAbsent(device, 500), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.observation, 'unreadable');
    assert.equal(error.details?.captureErrorReason, 'empty-helper-output');
    assert.equal(error.details?.readableCaptures, undefined);
    return true;
  });
});

test('strict wait absent reports capture-stalled when every capture stalls', async () => {
  vi.useFakeTimers();
  try {
    const { device, captureSnapshot } = cancelledAbsentDevice({
      cancellation: new AppError('COMMAND_FAILED', 'capture cancelled'),
    });
    const pending = waitAbsent(device, 20);
    const failure = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, WAIT_REASONS.captureStalled.reason);
      assert.equal(error.details?.captureStalled, true);
      assert.equal(error.details?.readableCaptures, 0);
      return true;
    });

    await vi.advanceTimersByTimeAsync(20);
    await failure;
    assert.equal(captureSnapshot.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('strict wait absent keeps target-present evidence when a steady-state capture is cancelled', async () => {
  vi.useFakeTimers();
  try {
    const { device, captureSnapshot } = cancelledAbsentDevice({
      firstSnapshot: snapshot('Removed'),
      cancellation: new AppError('COMMAND_FAILED', 'capture cancelled'),
    });
    const pending = waitAbsent(device, 20);
    const failure = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, WAIT_REASONS.targetPresent.reason);
      assert.equal(error.details?.readableCaptures, 1);
      assert.equal(error.details?.readinessPhase, undefined);
      return true;
    });

    await vi.advanceTimersByTimeAsync(20);
    await failure;
    assert.equal(captureSnapshot.mock.calls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});

test('strict wait absent preserves runner-restart exhaustion over an earlier present capture', async () => {
  vi.useFakeTimers();
  try {
    const { device, captureSnapshot } = cancelledAbsentDevice({
      firstSnapshot: snapshot('Removed'),
      cancellation: new AppError('COMMAND_FAILED', 'request cancelled', {
        runnerRestarted: true,
        runnerRestartReason: 'runner_readiness_preflight_failed_before_command_send',
      }),
    });
    const pending = waitAbsent(device, 20);
    const failure = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, WAIT_REASONS.runnerRestartExhausted.reason);
      assert.equal(error.details?.runnerRestarted, true);
      assert.equal(error.details?.readableCaptures, 1);
      assert.equal(error.details?.captureStalled, undefined);
      return true;
    });

    await vi.advanceTimersByTimeAsync(20);
    await failure;
    assert.equal(captureSnapshot.mock.calls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});

test('strict wait absent keeps runner-restart exhaustion as the deadline reason', async () => {
  vi.useFakeTimers();
  try {
    const { device, captureSnapshot } = cancelledAbsentDevice({
      cancellation: new AppError('COMMAND_FAILED', 'request cancelled', {
        runnerRestarted: true,
        runnerRestartReason: 'runner_readiness_preflight_failed_before_command_send',
      }),
    });
    const pending = waitAbsent(device, 20);
    const failure = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, WAIT_REASONS.runnerRestartExhausted.reason);
      assert.equal(error.details?.readableCaptures, 0);
      return true;
    });

    await vi.advanceTimersByTimeAsync(20);
    await failure;
    assert.equal(captureSnapshot.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('strict wait absent preserves readiness exhaustion over an earlier present capture', async () => {
  vi.useFakeTimers();
  try {
    const { device, captureSnapshot } = cancelledAbsentDevice({
      firstSnapshot: snapshot('Removed'),
      cancellation: new AppError('COMMAND_FAILED', 'request cancelled', {
        readinessPhase: 'target-discovery',
      }),
    });
    const pending = waitAbsent(device, 20);
    const failure = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, WAIT_REASONS.readinessExhausted.reason);
      assert.equal(error.details?.readinessPhase, 'target-discovery');
      assert.equal(error.details?.readableCaptures, 1);
      return true;
    });

    await vi.advanceTimersByTimeAsync(20);
    await failure;
    assert.equal(captureSnapshot.mock.calls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});
