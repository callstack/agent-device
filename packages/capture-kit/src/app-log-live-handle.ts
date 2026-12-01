import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import type {
  AppLogCompletion,
  AppLogLiveHandle,
  AppLogLiveSnapshot,
} from '@agent-device/contracts/app-log-runtime';
import {
  type CleanupOutcome,
  type FinishOutcome,
  isConfirmedCleanup,
  createRetryableCleanup,
} from '@agent-device/contracts/durable-resource';

type AppLogLiveHandleImplementation = Readonly<{
  inspect(): AppLogLiveSnapshot;
  finish(): Promise<FinishOutcome<AppLogCompletion>>;
  forceCleanup(): Promise<CleanupOutcome>;
}>;

/** Internal idempotent adapter underlying the narrower public handle factories. */
export function createAppLogLiveHandle(
  implementation: AppLogLiveHandleImplementation,
): AppLogLiveHandle {
  let finish: Promise<FinishOutcome<AppLogCompletion>> | undefined;
  return Object.freeze({
    inspect: () => implementation.inspect(),
    // Only a settled finish stays memoized: one whose cleanup is pending is asked again.
    finish: () =>
      (finish ??= implementation.finish().then((outcome) => {
        if (outcome.status === 'cleanup-pending') finish = undefined;
        return outcome;
      })),
    ...createRetryableCleanup(() => implementation.forceCleanup(), assertConfirmedCleanup),
  });
}

/** Derives forced cleanup from an idempotent finish transaction. */
export function createAppLogLiveHandleFromFinish(
  implementation: Readonly<{
    inspect(): AppLogLiveSnapshot;
    finish(): Promise<FinishOutcome<AppLogCompletion>>;
  }>,
): AppLogLiveHandle {
  return createAppLogLiveHandle({
    inspect: implementation.inspect,
    finish: implementation.finish,
    forceCleanup: async () => {
      const outcome = await implementation.finish();
      return outcome.status === 'cleanup-pending'
        ? { status: 'cleanup-pending', reason: outcome.reason, message: outcome.message }
        : outcome.cleanup;
    },
  });
}

function assertConfirmedCleanup(outcome: CleanupOutcome, cause?: unknown): void {
  if (isConfirmedCleanup(outcome)) return;
  throw new AppError(
    'COMMAND_FAILED',
    outcome.message ?? 'Durable resource cleanup could not be confirmed',
    {
      reason: outcome.reason,
      retriable: outcome.reason !== DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      hint:
        outcome.reason === DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason
          ? 'Use the current resource owner or recovery record before retrying cleanup.'
          : 'Keep the recovery record and retry cleanup through the exact runtime owner.',
    },
    cause,
  );
}

/** Runs cleanup in order and retains failed steps for retry. */
export async function settleAppLogCleanupSteps(
  steps: Set<() => Promise<void>>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
      steps.delete(step);
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}
