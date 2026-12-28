import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import { IOS_DEVICE, IOS_SIMULATOR } from './device-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import { appleRunnerTestHost } from '../test-host.ts';

const {
  mockEnsureXctestrunArtifact,
  mockGetFreePort,
  mockIsProcessAlive,
  mockIsProcessGroupAlive,
  mockPrepareXctestrunWithEnv,
  mockResolveExpectedRunnerCacheMetadata,
  mockResolveRunnerDerivedPath,
  mockRunAppleToolCommand,
  mockRunCmdBackground,
  mockRunXcrun,
  mockSignalPidsBestEffort,
  mockSignalProcessGroupBestEffort,
  mockWaitForRunner,
} = vi.hoisted(() => ({
  mockEnsureXctestrunArtifact: vi.fn(),
  mockGetFreePort: vi.fn(),
  mockIsProcessAlive: vi.fn(),
  mockIsProcessGroupAlive: vi.fn(),
  mockPrepareXctestrunWithEnv: vi.fn(),
  mockResolveExpectedRunnerCacheMetadata: vi.fn(),
  mockResolveRunnerDerivedPath: vi.fn(),
  mockRunAppleToolCommand: vi.fn(),
  mockRunCmdBackground: vi.fn(),
  mockRunXcrun: vi.fn(),
  // Runner child pids here are fabricated (4141..4444); see runner-session.test.ts.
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

vi.mock('../runner-startup-transport.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-startup-transport.ts')>(
    '../runner-startup-transport.ts',
  );
  return {
    ...actual,
    waitForRunner: mockWaitForRunner,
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
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import {
  abortAllIosRunnerSessions,
  ensureRunnerSession,
  readRunnerSessionLiveness,
} from '../runner-session.ts';
import { DEFAULT_RUNNER_START_BUDGET_MS } from '../runner-start-budget.ts';
import { RUNNER_STARTUP_TIMEOUT_MS } from '../runner-startup-transport.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { RunnerCommand } from '../runner-contract.ts';
import type { RunnerLease } from '../runner-lease.ts';
import { executeRunnerCommand, prepareLocalIosRunner } from '../runner-lifecycle.ts';
import {
  captureDiagnostics,
  RUNNER_CACHE_METADATA_FIXTURE,
  RUNNER_CACHE_KEY_FIXTURE,
} from './runner-session-fixtures.ts';

const SNAPSHOT = { command: 'snapshot', appBundleId: 'com.example.demo' } as const;

function callerDeadline(): DOMException {
  return new DOMException('Wait deadline exceeded', 'TimeoutError');
}

const PRESS: RunnerCommand = { command: 'tap', x: 1, y: 1 };

function readinessCanceled(error: unknown): boolean {
  return (
    isRequestCanceledError(error) &&
    (error as { details?: { readinessPhase?: string } }).details?.readinessPhase === 'runner-start'
  );
}

// Root-registry writers (`request/cancel.ts`) are not visible to the package;
// this reproduces the same canceled-set/AbortController-map model locally and
// backs the host's read-only `isRequestCanceled`/`getRequestSignal` with it,
// so call sites below keep the original registerRequestAbort/markRequestCanceled/
// clearRequestCanceled/getRequestSignal names and semantics.
const canceledRequestIds = new Set<string>();
const requestAbortControllers = new Map<string, AbortController>();

function registerRequestAbort(requestId: string | undefined): void {
  if (!requestId) return;
  const controller = new AbortController();
  requestAbortControllers.set(requestId, controller);
  if (canceledRequestIds.has(requestId)) {
    controller.abort(createRequestCanceledError());
  }
}

function markRequestCanceled(requestId: string | undefined): void {
  if (!requestId) return;
  canceledRequestIds.add(requestId);
  requestAbortControllers.get(requestId)?.abort(createRequestCanceledError());
}

function clearRequestCanceled(requestId: string | undefined): void {
  if (!requestId) return;
  canceledRequestIds.delete(requestId);
  requestAbortControllers.delete(requestId);
}

function getRequestSignal(requestId: string | undefined): AbortSignal | undefined {
  if (!requestId) return undefined;
  return requestAbortControllers.get(requestId)?.signal;
}

beforeEach(async () => {
  // Installed before the leading `abortAllIosRunnerSessions()` cleanup below:
  // that cleanup can dispose a session a PRIOR test deliberately left running
  // (e.g. the survivor in the previous test), so the host overrides must
  // already be in place before that disposal fires, not after.
  canceledRequestIds.clear();
  requestAbortControllers.clear();
  appleRunnerTestHost.update({
    isRequestCanceled: (requestId) => requestId !== undefined && canceledRequestIds.has(requestId),
    getRequestSignal,
    // `setRunnerLeaseOwnerStateDir` is a root-only mutator (runner-owner-state.ts)
    // the package cannot see; overriding the host's read side reproduces the
    // same "no configured owner state dir" state directly.
    leaseOwnerStateDir: () => undefined,
    runCmdBackground: mockRunCmdBackground,
    isProcessAlive: mockIsProcessAlive,
    isProcessGroupAlive: mockIsProcessGroupAlive,
    signalPidsBestEffort: mockSignalPidsBestEffort,
    signalProcessGroupBestEffort: mockSignalProcessGroupBestEffort,
    runAppleToolCommand: mockRunAppleToolCommand,
    runXcrun: mockRunXcrun,
  });
  await abortAllIosRunnerSessions();
  vi.resetAllMocks();
  process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR = mkdtempForTestSync(
    'agent-device-runner-cancellation-test-',
  );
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
  mockGetFreePort.mockResolvedValue(8123);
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
  mockWaitForRunner.mockResolvedValue(runnerResponse({ uptimeMs: 1 }));
});

test('direct command cancellation reaches runner launch without a registered request', async () => {
  const controller = new AbortController();
  const device = { ...IOS_SIMULATOR, id: 'runner-direct-signal-sim' };
  mockRunCmdBackground.mockImplementationOnce((_cmd, _args, options) => {
    assert.equal(options?.signal?.aborted, false);
    controller.abort(new Error('client disconnected'));
    assert.equal(options?.signal?.aborted, true);
    return makeBackgroundRunner(4141);
  });

  await assert.rejects(
    executeRunnerCommand(
      device,
      { command: 'snapshot', appBundleId: 'com.example.demo' },
      { signal: controller.signal, logPath: '/tmp/runner.log' },
    ),
    (error: unknown) => isRequestCanceledError(error),
  );

  assert.equal(readRunnerSessionLiveness(device.id), null);
});

test.each<[string, number, string, (device: DeviceInfo) => Promise<unknown>]>([
  [
    'an ordinary press',
    45_000,
    '20',
    // Only the start is under test: no runner listens for the press itself.
    async (device) => await executeRunnerCommand(device, PRESS, {}).catch(() => {}),
  ],
  [
    'the open that booted the simulator',
    120_000,
    '60',
    async (device) =>
      await prepareLocalIosRunner(device, { healthTimeoutMs: 120_000, coldBoot: true }),
  ],
])('%s waits its own time for a new runner', async (_label, readinessMs, seconds, start) => {
  await start({ ...IOS_SIMULATOR, id: `runner-window-${seconds}-sim` });

  const waitedMs = mockWaitForRunner.mock.calls[0]?.[4] as number;
  assert.ok(waitedMs <= readinessMs && waitedMs > readinessMs - 20_000, String(waitedMs));
  const args = mockRunCmdBackground.mock.calls[0]?.[1] as string[];
  assert.equal(args[args.indexOf('-destination-timeout') + 1], seconds);
});

/**
 * A `wait` poll bounds each attempt with a `TimeoutError` deadline. When that deadline lands while the
 * runner is still starting, the start it interrupts is the one the retry needs: the launch must not be
 * killed and the session must stay registered as starting, so the next request joins it and spends
 * what is left of the launch budget, not a fresh one (#2894).
 */
test('a caller deadline during runner start leaves the starting runner for the next request', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const controller = new AbortController();
    const device = { ...IOS_SIMULATOR, id: 'runner-caller-deadline-sim' };
    let launchSignal: AbortSignal | undefined;
    mockRunCmdBackground.mockImplementationOnce((_cmd, _args, options) => {
      launchSignal = options?.signal;
      return makeBackgroundRunner(4545);
    });
    mockWaitForRunner.mockImplementationOnce(async () => {
      controller.abort(callerDeadline());
      throw createRequestCanceledError();
    });

    await assert.rejects(
      executeRunnerCommand(device, SNAPSHOT, {
        signal: controller.signal,
        logPath: '/tmp/runner.log',
      }),
      readinessCanceled,
    );
    assert.equal(launchSignal?.aborted, false, 'the launch outlives the caller deadline');
    assert.equal(readRunnerSessionLiveness(device.id)?.liveness, 'starting');
    assert.deepEqual(readRetainedLeaseDeviceIds(), [device.id]);

    vi.setSystemTime(Date.now() + 10_000);
    await executeRunnerCommand(device, SNAPSHOT, { logPath: '/tmp/runner.log' });

    assert.equal(mockRunCmdBackground.mock.calls.length, 1, 'the retry did not launch again');
    assert.equal(
      mockWaitForRunner.mock.calls[1]?.[4],
      RUNNER_STARTUP_TIMEOUT_MS - 10_000,
      'the joiner measures readiness from the launch, not from its own arrival',
    );
    assert.equal(readRunnerSessionLiveness(device.id)?.liveness, 'ready');
  } finally {
    vi.useRealTimers();
  }
});

/**
 * A cold open can stop waiting for its runner and then take its snapshot. On a busy fresh host that
 * runner is older than the ordinary 45 s window but still launching, so the snapshot must join it:
 * a restart there cost a cold open over a minute and its request limit (#6095).
 */
test.each([
  ['joins the runner of a cold boot', { coldBoot: true }, 1],
  ['replaces an ordinary runner', {}, 2],
])('a command 60 s after the launch %s', async (_label, options, launches) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const device = { ...IOS_SIMULATOR, id: `runner-joined-late-${launches}-sim` };
    const started = await ensureRunnerSession(device, { ...options, logPath: '/tmp/runner.log' });
    assert.equal(started.state, 'starting');

    vi.setSystemTime(Date.now() + 60_000);
    await executeRunnerCommand(device, SNAPSHOT, { logPath: '/tmp/runner.log' });

    assert.equal(mockRunCmdBackground.mock.calls.length, launches);
    const joined = readRunnerSessionLiveness(device.id)?.sessionId === started.sessionId;
    assert.equal(joined, launches === 1);
    if (joined) assert.equal(mockWaitForRunner.mock.calls[0]?.[4], 60_000);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * A runner whose process stays up but never answers must not be joined forever: once the launch
 * budget recorded on the session is spent, the next request retires it and launches again, however
 * the earlier joiners' waits ended (#2894).
 */
test('a request joining a start past its launch budget retires the runner and launches again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const first = new AbortController();
    const device = { ...IOS_SIMULATOR, id: 'runner-launch-budget-sim' };
    mockRunCmdBackground
      .mockReturnValueOnce(makeBackgroundRunner(4646))
      .mockReturnValueOnce(makeBackgroundRunner(4747));
    mockWaitForRunner.mockImplementationOnce(async () => {
      first.abort(callerDeadline());
      throw createRequestCanceledError();
    });

    await assert.rejects(
      executeRunnerCommand(device, SNAPSHOT, { signal: first.signal, logPath: '/tmp/runner.log' }),
      readinessCanceled,
    );
    const hung = readRunnerSessionLiveness(device.id);
    assert.equal(hung?.liveness, 'starting');

    vi.setSystemTime(Date.now() + RUNNER_STARTUP_TIMEOUT_MS + 1);
    const second = new AbortController();
    const diagnostics = await captureDiagnostics(async () => {
      await executeRunnerCommand(device, SNAPSHOT, {
        signal: second.signal,
        logPath: '/tmp/runner.log',
      });
    });

    assert.match(diagnostics, /runner_launch_budget_exhausted/);
    assert.equal(mockRunCmdBackground.mock.calls.length, 2, 'the hung runner was replaced');
    const relaunched = readRunnerSessionLiveness(device.id);
    assert.equal(relaunched?.liveness, 'ready');
    assert.notEqual(relaunched?.sessionId, hung?.sessionId);
    assert.deepEqual(readRetainedLeaseDeviceIds(), [device.id]);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * The start runs detached under the session lock. A caller whose deadline lands during the cold
 * xctestrun build leaves on time with the readiness verdict, the build is neither killed nor
 * repeated, and the next request queues behind it and joins the session it registers (#2894).
 */
test('a caller deadline during the xctestrun build leaves on time and the next request joins that start', async () => {
  const controller = new AbortController();
  const device = { ...IOS_SIMULATOR, id: 'runner-build-deadline-sim' };
  let releaseBuild: () => void = () => {};
  const buildReleased = new Promise<void>((resolve) => {
    releaseBuild = resolve;
  });
  let buildSignal: AbortSignal | undefined;
  mockEnsureXctestrunArtifact.mockImplementationOnce(async (_device, options) => {
    buildSignal = options.budget?.signal;
    controller.abort(callerDeadline());
    await buildReleased;
    return {
      xctestrunPath: '/tmp/base-runner.xctestrun',
      derived: '/tmp/derived',
      cacheKey: RUNNER_CACHE_KEY_FIXTURE,
      cache: 'miss',
      artifact: 'rebuilt',
      buildMs: 12,
      xctestrunPathSource: 'build',
    };
  });

  await assert.rejects(
    executeRunnerCommand(device, SNAPSHOT, {
      signal: controller.signal,
      logPath: '/tmp/runner.log',
    }),
    readinessCanceled,
  );
  assert.equal(mockRunCmdBackground.mock.calls.length, 0, 'the caller left before the launch');
  assert.equal(buildSignal?.aborted, false, 'the build outlives the caller deadline');
  assert.equal(readRunnerSessionLiveness(device.id), null);

  const joined = executeRunnerCommand(device, SNAPSHOT, { logPath: '/tmp/runner.log' });
  releaseBuild();
  await joined;

  assert.equal(mockEnsureXctestrunArtifact.mock.calls.length, 1, 'the joiner did not build again');
  assert.equal(mockRunCmdBackground.mock.calls.length, 1, 'the joiner did not launch again');
  assert.equal(readRunnerSessionLiveness(device.id)?.liveness, 'ready');
});

/**
 * A start that outlives its caller is bounded by a clock it owns. The caller's deadline fires mid
 * build, the daemon then clears the request's abort registration without aborting it, and the build
 * never finishes on its own: the default start budget must end it, release the session lock, and let
 * the request queued behind it start over (#2894 review).
 */
test('a wedged build with no caller left is ended by the default start budget and frees the device', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const requestId = 'runner-wedged-build-request';
  registerRequestAbort(requestId);
  try {
    const controller = new AbortController();
    const device = { ...IOS_SIMULATOR, id: 'runner-wedged-build-sim' };
    const build = wedgeXctestrunBuild(() => controller.abort(callerDeadline()));
    const budgetOpenedAt = Date.now();

    await assert.rejects(
      settleUnderFakeTimers(
        executeRunnerCommand(device, SNAPSHOT, {
          requestId,
          signal: controller.signal,
          logPath: '/tmp/runner.log',
        }),
      ),
      readinessCanceled,
    );
    clearRequestCanceled(requestId);
    assert.equal(build.signal?.aborted, false, 'the caller deadline left the build running');
    assert.ok(
      build.remainingMs !== undefined && build.remainingMs <= DEFAULT_RUNNER_START_BUDGET_MS,
      'the build budget derives from the start budget',
    );

    const next = executeRunnerCommand(device, SNAPSHOT, { logPath: '/tmp/runner.log' });
    const diagnostics = await captureDiagnostics(async () => {
      await vi.advanceTimersByTimeAsync(
        DEFAULT_RUNNER_START_BUDGET_MS - (Date.now() - budgetOpenedAt),
      );
      assert.equal(build.signal?.aborted, true, 'the start budget ended the wedged build');
      assert.equal(
        (build.signal?.reason as AppError | undefined)?.details?.reason,
        'runner_start_budget_exhausted',
      );
      await next;
    });

    assert.match(diagnostics, /ios_runner_detached_start_failed/);
    assert.match(diagnostics, /runner_start_budget_exhausted/);
    assert.ok(
      Date.now() - budgetOpenedAt < DEFAULT_RUNNER_START_BUDGET_MS + 5_000,
      'the queued request settled as soon as the budget released the lock',
    );
    assert.equal(mockEnsureXctestrunArtifact.mock.calls.length, 2, 'the next request built anew');
    assert.equal(mockRunCmdBackground.mock.calls.length, 1, 'only the next request launched');
    assert.equal(readRunnerSessionLiveness(device.id)?.liveness, 'ready');
    assert.deepEqual(readRetainedLeaseDeviceIds(), [device.id]);
  } finally {
    clearRequestCanceled(requestId);
    vi.useRealTimers();
  }
});

/** An explicit `startupTimeoutMs` is the start's whole budget, build included, ahead of the default. */
test('an explicit startupTimeoutMs bounds the whole start ahead of the default budget', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const device = { ...IOS_SIMULATOR, id: 'runner-explicit-start-budget-sim' };
    const build = wedgeXctestrunBuild();
    const startedAt = Date.now();

    const command = executeRunnerCommand(device, SNAPSHOT, {
      startupTimeoutMs: 30_000,
      logPath: '/tmp/runner.log',
    });
    command.catch(() => {});
    await settleUnderFakeTimers(build.started);
    assert.ok(
      build.remainingMs !== undefined && build.remainingMs <= 30_000,
      'the build budget derives from the explicit start budget',
    );

    await vi.advanceTimersByTimeAsync(30_000 - (Date.now() - startedAt));
    await assert.rejects(
      settleUnderFakeTimers(command),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === 'runner_start_budget_exhausted' &&
        error.details?.timeoutMs === 30_000,
    );

    assert.equal(build.signal?.aborted, true, 'the explicit budget ended the wedged build');
    assert.ok(Date.now() - startedAt < DEFAULT_RUNNER_START_BUDGET_MS);
    assert.equal(mockRunCmdBackground.mock.calls.length, 0, 'nothing was launched');
    assert.equal(readRunnerSessionLiveness(device.id), null);
    assert.deepEqual(readRetainedLeaseDeviceIds(), []);
  } finally {
    vi.useRealTimers();
  }
});

test('prepare cancellation stops only its runner and preserves unrelated prep', async () => {
  const survivorRequestId = 'prepare-runner-survivor-B';
  const canceledRequestId = 'prepare-runner-canceled-A';
  const survivorDevice = { ...IOS_SIMULATOR, id: 'prepare-survivor-sim' };
  const canceledDevice = { ...IOS_DEVICE, id: 'prepare-canceled-device' };
  registerRequestAbort(survivorRequestId);
  registerRequestAbort(canceledRequestId);

  try {
    await prepareLocalIosRunner(survivorDevice, {
      requestId: survivorRequestId,
      logPath: '/tmp/runner.log',
      healthTimeoutMs: 30_000,
    });
    assert.equal(readRunnerSessionLiveness(survivorDevice.id)?.liveness, 'ready');

    mockWaitForRunner.mockImplementation(async () => {
      markRequestCanceled(canceledRequestId);
      throw createRequestCanceledError();
    });
    await assert.rejects(
      prepareLocalIosRunner(canceledDevice, {
        requestId: canceledRequestId,
        logPath: '/tmp/runner.log',
        healthTimeoutMs: 30_000,
      }),
      (error: unknown) => isRequestCanceledError(error),
    );

    assert.equal(getRequestSignal(canceledRequestId)?.aborted, true);
    assert.equal(
      mockRunCmdBackground.mock.calls.at(-1)?.[2]?.signal?.aborted,
      true,
      'the request cancel reached the canceled launch',
    );
    assert.equal(readRunnerSessionLiveness(canceledDevice.id), null);
    assert.equal(readRunnerSessionLiveness(survivorDevice.id)?.liveness, 'ready');
  } finally {
    clearRequestCanceled(survivorRequestId);
    clearRequestCanceled(canceledRequestId);
  }
});

test('normal command cancellation during launch or initial readiness retains no session or lease', async () => {
  const survivorRequestId = 'runner-command-survivor';
  const launchCanceledRequestId = 'runner-command-launch-canceled';
  const readinessCanceledRequestId = 'runner-command-readiness-canceled';
  const survivorDevice = { ...IOS_SIMULATOR, id: 'runner-command-survivor-sim' };
  const launchCanceledDevice = { ...IOS_DEVICE, id: 'runner-command-launch-canceled-device' };
  const readinessCanceledDevice = {
    ...IOS_DEVICE,
    id: 'runner-command-readiness-canceled-device',
  };
  registerRequestAbort(survivorRequestId);
  registerRequestAbort(launchCanceledRequestId);
  registerRequestAbort(readinessCanceledRequestId);

  try {
    await executeRunnerCommand(
      survivorDevice,
      { command: 'snapshot', appBundleId: 'com.example.demo' },
      { requestId: survivorRequestId, logPath: '/tmp/runner.log' },
    );
    assert.equal(readRunnerSessionLiveness(survivorDevice.id)?.liveness, 'ready');

    mockRunCmdBackground.mockImplementationOnce((_cmd, _args, options) => {
      assert.equal(options?.signal?.aborted, false);
      markRequestCanceled(launchCanceledRequestId);
      assert.equal(options?.signal?.aborted, true, 'the request cancel reaches the launch');
      return makeBackgroundRunner(4343);
    });

    await assert.rejects(
      executeRunnerCommand(
        launchCanceledDevice,
        { command: 'snapshot', appBundleId: 'com.example.demo' },
        { requestId: launchCanceledRequestId, logPath: '/tmp/runner.log' },
      ),
      (error: unknown) => isRequestCanceledError(error),
    );

    mockRunCmdBackground.mockReturnValue(makeBackgroundRunner(4444));
    mockWaitForRunner.mockImplementationOnce(async () => {
      markRequestCanceled(readinessCanceledRequestId);
      throw createRequestCanceledError();
    });
    await assert.rejects(
      executeRunnerCommand(
        readinessCanceledDevice,
        { command: 'snapshot', appBundleId: 'com.example.demo' },
        { requestId: readinessCanceledRequestId, logPath: '/tmp/runner.log' },
      ),
      (error: unknown) => isRequestCanceledError(error),
    );

    assert.equal(readRunnerSessionLiveness(launchCanceledDevice.id), null);
    assert.equal(readRunnerSessionLiveness(readinessCanceledDevice.id), null);
    assert.equal(readRunnerSessionLiveness(survivorDevice.id)?.liveness, 'ready');
    assert.deepEqual(readRetainedLeaseDeviceIds(), [survivorDevice.id]);
  } finally {
    clearRequestCanceled(survivorRequestId);
    clearRequestCanceled(launchCanceledRequestId);
    clearRequestCanceled(readinessCanceledRequestId);
  }
});

type WedgedXctestrunBuild = {
  /** The budget signal the build was handed; set once the build began. */
  signal?: AbortSignal;
  /** What the build budget had left when the build began. */
  remainingMs?: number;
  /** Resolves when the build began. */
  started: Promise<void>;
};

/**
 * A build that never finishes on its own: like the real xcodebuild exec, it ends only when the budget
 * signal it was handed aborts, and then with the cancelled-command error the exec layer raises.
 */
function wedgeXctestrunBuild(onStart?: () => void): WedgedXctestrunBuild {
  let markStarted: () => void = () => {};
  const build: WedgedXctestrunBuild = {
    started: new Promise<void>((resolve) => {
      markStarted = resolve;
    }),
  };
  mockEnsureXctestrunArtifact.mockImplementationOnce(async (_device, options) => {
    const signal: AbortSignal = options.budget.signal;
    build.signal = signal;
    build.remainingMs = options.budget.deadline?.remainingMs();
    markStarted();
    onStart?.();
    await new Promise<never>((_, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(createRequestCanceledError(undefined, signal.reason)),
        { once: true },
      );
    });
  });
  return build;
}

/**
 * Awaits a promise whose path may park on faked timers: the clock is advanced in small steps until
 * it settles, so the test never has to know which step waited. The steps spend fake time, which is
 * why budgets are measured from a `Date.now()` mark the test took itself.
 */
async function settleUnderFakeTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  tracked.catch(() => {});
  for (let step = 0; step < 500 && !settled; step += 1) {
    await vi.advanceTimersByTimeAsync(10);
  }
  return await tracked;
}

function readRetainedLeaseDeviceIds(): string[] {
  return fs.readdirSync(process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR!).map((entry) => {
    const contents = fs.readFileSync(
      path.join(process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR!, entry),
      'utf8',
    );
    return (JSON.parse(contents) as RunnerLease).deviceId;
  });
}

function makeBackgroundRunner(pid: number) {
  return {
    child: {
      pid,
      exitCode: null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    },
    wait: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  };
}

function runnerResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: true, data }));
}
