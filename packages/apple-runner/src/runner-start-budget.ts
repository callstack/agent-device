import type { DeviceInfo } from '@agent-device/kernel/device';
import { RUNNER_STARTUP_TIMEOUT_MS } from './runner-startup-transport.ts';
import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { emitDiagnostic } from './host.ts';
import { isCallerDeadlineAbortReason, resolveRunnerStartupSignal } from './runner-contract.ts';
import {
  addRunnerStartWaiter,
  cancelRunnerStartWaiter,
  createRunnerPhaseBudget,
  requireRunnerPhaseRemainingMs,
  markRunnerStartRetryPending,
  releaseRunnerStartWaiter,
  type RunnerPhaseBudget,
  type RunnerStartAdmission,
} from './runner-xctestrun.ts';
import { stopRunnerPrepProcessesWithoutLiveOwner } from './runner-disposal.ts';
import { normalizeRunnerStartupTimeoutMs, type RunnerSession } from './runner-session-types.ts';
import type { AppleRunnerLifecycleOptions } from './runner-provider.ts';

const RUNNER_START_BUDGET_REASONS = {
  // Starting the Apple runner took longer than its start budget; the next request starts over.
  startBudgetExhausted: { reason: 'runner_start_budget_exhausted' },
} as const satisfies ReasonTable<'apple runner'>;

type RunnerSessionOptions = AppleRunnerLifecycleOptions;

/**
 * What a runner start may spend when its caller sets no `startupTimeoutMs`: the reuse probe,
 * adoption, boot, device readiness, the xctestrun build and the launch, on one clock the start owns
 * (#2894). Sized for a cold build: `prepare` defaults to 240 s for the same work plus its health
 * check (`PREPARE_STARTUP_BUDGET_MS`), the iOS CI lane gives a cold `prepare` on a shared macOS
 * runner 420 s (`AGENT_DEVICE_IOS_PREPARE_TIMEOUT_MS`), and a daemon queued on another process's
 * build of the same artifact already gives up after 10 minutes
 * (`RUNNER_XCTESTRUN_CACHE_LOCK_TIMEOUT_MS`). The two ceilings agree, so a start never waits on a
 * peer's build longer than it would spend on its own.
 */
export const DEFAULT_RUNNER_START_BUDGET_MS = 10 * 60_000;

/**
 * The budget one runner start spends, with the clock that enforces it. The abort fires when the
 * deadline is spent, so every step that takes the signal (the xctestrun build and the launch kill
 * their process tree through exec, the probes stop retrying) ends on the same clock the deadline
 * reads. `close` retires the timer once the start has settled: a registered session is bounded by
 * its {@link RunnerSession.launchDeadline} from then on, never by this abort.
 */
export type RunnerStartBudget = Readonly<{
  phase: RunnerPhaseBudget;
  timeoutMs: number;
  explicit: boolean;
  exhausted: AbortSignal;
  close: () => void;
}>;

/**
 * Opens the start's budget from `startupTimeoutMs`, or {@link DEFAULT_RUNNER_START_BUDGET_MS}
 * when the caller sets none. The startup signal (a cancelled request, never a caller's deadline)
 * and the budget's own expiry abort the same signal.
 */
export function openRunnerStartBudget(options: RunnerSessionOptions): RunnerStartBudget {
  const explicitTimeoutMs = normalizeRunnerStartupTimeoutMs(options.startupTimeoutMs);
  const timeoutMs = explicitTimeoutMs ?? DEFAULT_RUNNER_START_BUDGET_MS;
  const exhausted = new AbortController();
  const timer = setTimeout(() => {
    exhausted.abort(runnerStartBudgetExhaustedError(timeoutMs, explicitTimeoutMs !== undefined));
  }, timeoutMs);
  timer.unref?.();
  const startupSignal = resolveRunnerStartupSignal(options);
  const signal = startupSignal
    ? AbortSignal.any([startupSignal, exhausted.signal])
    : exhausted.signal;
  return {
    phase: createRunnerPhaseBudget(timeoutMs, signal),
    timeoutMs,
    explicit: explicitTimeoutMs !== undefined,
    exhausted: exhausted.signal,
    close: () => clearTimeout(timer),
  };
}

/** Says the start's own budget ran out, whichever step it was in; the next request starts over. */
function runnerStartBudgetExhaustedError(timeoutMs: number, explicit: boolean): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `Apple runner start exceeded its ${explicit ? 'startup timeout' : 'default start budget'} of ${timeoutMs}ms`,
    {
      reason: RUNNER_START_BUDGET_REASONS.startBudgetExhausted.reason,
      timeoutMs,
      retriable: true,
      hint: explicit
        ? 'Raise the startup timeout, or run `prepare ios-runner` first so the runner is built before it is needed.'
        : 'Run `prepare ios-runner --timeout <ms>` so the cold build has a budget of your choosing; the session runner.log names the step that stalled.',
    },
  );
}

/**
 * The start runs detached under the session lock; the caller only waits for it as long as its own
 * signal allows. A caller whose deadline lands during a cold xctestrun build leaves on time, the
 * build keeps going under the lock, and the next request for the device queues behind it and joins
 * the session it registers (#2894). Whatever the abort reason, the caller sees the same cancelled
 * request it would have seen from any later step. A start that fails after its caller left has
 * nobody to report to, so its failure is logged here.
 *
 * The two abort reasons get opposite treatment of the detached start, and the difference is the
 * whole point (#2894 vs #3177). A caller's own deadline (a bounded poll) must leave the start
 * running: it is the start the retry joins. A cancelled request means the caller wants nothing
 * more from this start, and the waiters are what hold a detached start's work alive: its spawn
 * carried the *starting* request's cancellation signal only when that request opened the start, so
 * a request that merely joined a start another request spawned has no path to it otherwise.
 *
 * The verdict belongs to the admission, not to this race: a waiter's cancellation closes the
 * start's admission and stops the device's prep children no live caller owns any more — and only
 * when it is the LAST interested one, because a build somebody is still waiting on belongs to that
 * waiter's work and one request must not SIGTERM another's out from under it. The closed admission
 * is what keeps the build it killed from being replaced by the start's next retry (#3220).
 */
export async function raceRunnerStartAgainstCaller(
  start: Promise<RunnerSession>,
  admission: RunnerStartAdmission,
  signal: AbortSignal | undefined,
): Promise<RunnerSession> {
  if (!signal) return await start;
  return await new Promise<RunnerSession>((resolve, reject) => {
    const interested = signal.aborted
      ? ('already-spent' as const)
      : addRunnerStartWaiter(admission, signal);
    const abort = () => {
      reject(createRequestCanceledError(undefined, signal.reason));
      start.catch(emitDetachedRunnerStartFailed);
      if (isCallerDeadlineAbortReason(signal.reason)) {
        if (interested === 'interested') releaseRunnerStartWaiter(admission, signal);
        // The start keeps running for this caller's retry (#2894), so its build stays owned:
        // another caller's cancellation must not reach work a retry is still owed.
        markRunnerStartRetryPending(admission);
        return;
      }
      // Even a caller canceled before its interest registered closes the start's admission: the
      // issue's pre-spawn window is exactly a cancel that arrives while the ledger is still
      // empty, and the closed admission is what refuses the spawn that would otherwise follow.
      if (cancelRunnerStartWaiter(admission, signal)) {
        void stopRunnerPrepProcessesWithoutLiveOwner(admission.deviceId);
      }
    };
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
    start.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
      if (interested === 'interested') releaseRunnerStartWaiter(admission, signal);
    });
  });
}

/**
 * The starting request's own interest in the start it opened, for the surface where the caller
 * hands over no `signal` at all: `raceRunnerStartAgainstCaller` registers nothing when there is
 * no signal to listen on, and without an owner entry here the start is invisible to the
 * last-waiter rule — a joiner canceling could then SIGTERM the live owner's build, which is the
 * exact protection the removed #3193 owner sniff used to provide. Keyed on the startup signal
 * (a cancelled request, never a deadline), so the owner's disconnect closes admission and stops
 * the build the same way a last waiter's does. Returns the release, called once the start
 * settles. A caller that did pass a signal already counts through the race; double-keying the
 * same caller would keep its cancellation from ever being the last one.
 */
export function reserveRunnerStartOwnerInterest(
  admission: RunnerStartAdmission,
  options: RunnerSessionOptions,
): () => void {
  const signal = options.signal ? undefined : resolveRunnerStartupSignal(options);
  if (!signal || addRunnerStartWaiter(admission, signal) !== 'interested') return () => {};
  const onAbort = () => {
    if (cancelRunnerStartWaiter(admission, signal)) {
      void stopRunnerPrepProcessesWithoutLiveOwner(admission.deviceId);
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', onAbort);
    releaseRunnerStartWaiter(admission, signal);
  };
}

/** A cancelled request killed its start on purpose; any other failure of a start nobody awaits is news. */
function emitDetachedRunnerStartFailed(error: unknown): void {
  if (isRequestCanceledError(error)) return;
  const appErr = error instanceof AppError ? error : undefined;
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_runner_detached_start_failed',
    data: {
      code: appErr?.code,
      reason: appErr?.details?.reason,
      error: error instanceof Error ? error.message : String(error),
    },
  });
}

/**
 * On a host still busy with a simulator's first boot, `xcodebuild` alone can take 60 s to find it
 * (`-destination-timeout`), before the runner app launches.
 */
export const SIMULATOR_RUNNER_READINESS_MS = 120_000;

/**
 * What the launched runner has to answer its first command, measured from launch. An explicit
 * `startupTimeoutMs` bounds the whole start, readiness included, so readiness gets what is left of
 * it. A defaulted start keeps the readiness window of its device kind:
 * the default budget is sized for a cold build, and a runner that never answers must not be joined
 * for the rest of it. Neither exceeds what the start budget has left.
 */
export function resolveRunnerLaunchReadinessMs(
  budget: RunnerStartBudget,
  device: Pick<DeviceInfo, 'kind'>,
): number {
  const remainingMs = Math.floor(budget.phase.deadline?.remainingMs() ?? budget.timeoutMs);
  const readinessMs =
    device.kind === 'simulator' ? SIMULATOR_RUNNER_READINESS_MS : RUNNER_STARTUP_TIMEOUT_MS;
  return budget.explicit ? remainingMs : Math.min(readinessMs, remainingMs);
}

/**
 * What the xctestrun build may spend: the rest of the start budget, which an explicit
 * `buildTimeoutMs` can only shorten. The build is the one step with no ceiling of its own, so a
 * start with no caller left is still ended by the clock it opened (#2894). Throws when the start
 * has nothing left, so a spent budget fails before xcodebuild is spawned.
 */
export function resolveRunnerBuildTimeoutMs(
  options: RunnerSessionOptions,
  budget: RunnerStartBudget,
): number {
  const remainingMs =
    requireRunnerPhaseRemainingMs(budget.phase, 'runner_xctestrun_build') ?? budget.timeoutMs;
  const explicitMs = normalizeRunnerStartupTimeoutMs(options.buildTimeoutMs);
  return explicitMs === undefined ? remainingMs : Math.min(explicitMs, remainingMs);
}
