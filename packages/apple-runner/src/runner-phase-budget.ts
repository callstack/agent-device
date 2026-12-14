import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { Deadline } from './host.ts';

const RUNNER_PHASE_BUDGET_REASONS = {
  // The Apple runner's budget ran out before the step in `details.phase` began; retry.
  phaseBudgetExhausted: { reason: 'runner_phase_budget_exhausted' },
} as const satisfies ReasonTable<'apple runner'>;

/**
 * Everything one runner phase may spend: the single clock every step of the phase reads,
 * and the owning request's cancellation. Created once, where the phase begins, and handed
 * on as this object — no step below receives a timeout number it could open a second phase
 * with, which is how a toolchain probe stall and the build once each spent the same budget (#2422).
 */
export type RunnerPhaseBudget = Readonly<{
  /** The phase's clock; absent when its owner carries no budget at all. */
  deadline?: Deadline;
  /** The owning request's cancellation signal, if it carries one. */
  signal?: AbortSignal;
}>;

/**
 * Opens a phase from the numeric timeout its public option carries: the one place a number
 * becomes a budget, so every boundary below it takes the {@link RunnerPhaseBudget} instead.
 */
export function createRunnerPhaseBudget(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): RunnerPhaseBudget {
  const bounded = timeoutMs !== undefined && Number.isFinite(timeoutMs);
  return {
    deadline: bounded ? Deadline.fromTimeoutMs(Math.max(0, timeoutMs)) : undefined,
    signal,
  };
}

/**
 * What the phase has left for its next step, or `undefined` when it carries no deadline.
 * Throws rather than returning zero, so a spent phase fails before it spawns.
 */
export function requireRunnerPhaseRemainingMs(
  budget: RunnerPhaseBudget | undefined,
  phase: string,
): number | undefined {
  const deadline = budget?.deadline;
  if (!deadline) return undefined;
  const remainingMs = Math.floor(deadline.remainingMs());
  if (remainingMs <= 0) throw runnerPhaseBudgetExhaustedError(phase);
  return remainingMs;
}

/** Says the phase budget ran out, not that the step it would have run is broken. */
export function runnerPhaseBudgetExhaustedError(phase: string): AppError {
  return new AppError('COMMAND_FAILED', 'The Apple runner budget ran out before this step began', {
    phase,
    reason: RUNNER_PHASE_BUDGET_REASONS.phaseBudgetExhausted.reason,
    retriable: true,
  });
}
