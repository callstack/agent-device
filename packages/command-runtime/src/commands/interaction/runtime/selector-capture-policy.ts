import { WEB_SNAPSHOT_REASONS } from '@agent-device/contracts/web-provider';
import type { CapturedSnapshot } from './selector-read-shared.ts';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { selectorContainsKey, type IsPredicate } from '@agent-device/selectors';
import { absenceUnreadableError } from '@agent-device/selectors/absence-observation-errors';
import {
  planTestIdAbsence,
  resolveAbsenceObservationState,
  type ResolvedAbsenceObservation,
} from '@agent-device/selectors/absence-observation-resolution';
import { toBackendContext } from '../../runtime-common.ts';
import type { SelectorWaitRuntime, WaitCommandContext } from './selector-wait.ts';

export type SelectorCapturePolicy = {
  includeRects: boolean;
  requireTestIds?: boolean;
  interactiveOnly: boolean;
};

export function deriveSelectorCapturePolicy(predicate?: IsPredicate): SelectorCapturePolicy {
  return {
    includeRects: predicate === 'visible' || predicate === 'hidden',
    interactiveOnly: false,
  };
}

export async function observeAbsence(
  runtime: SelectorWaitRuntime,
  options: WaitCommandContext,
  command: 'is' | 'wait',
  expression: string,
  capture: (policy: SelectorCapturePolicy) => Promise<CapturedSnapshot>,
): Promise<ResolvedAbsenceObservation> {
  const { platform, readTestIds } = runtime.backend;
  const readPlan = async () => {
    try {
      if (!readTestIds)
        throw new AppError('UNSUPPORTED_OPERATION', 'Web test ID capture is unavailable.');
      const ids = await readTestIds(toBackendContext(runtime, options));
      return planTestIdAbsence(expression, ids);
    } catch (error) {
      if (isRequestCanceledError(error)) throw error;
      throw absenceUnreadableError(expression, error, command);
    }
  };
  const plan =
    platform === 'web' && selectorContainsKey(expression, 'id') ? await readPlan() : undefined;
  if (plan && !plan.selector) return plan.fallback;
  let captured;
  try {
    captured = await capture(
      plan?.includeRects
        ? { includeRects: true, requireTestIds: true, interactiveOnly: false }
        : deriveSelectorCapturePolicy(),
    );
  } catch (error) {
    if (isRequestCanceledError(error)) throw error;
    const failedId =
      error instanceof AppError &&
      error.details?.reason === WEB_SNAPSHOT_REASONS.testIdReadFailed.reason;
    if (command === 'wait' && !failedId) throw error;
    throw absenceUnreadableError(expression, error, command);
  }
  const resolved = await resolveAbsenceObservationState(
    captured.snapshot,
    plan?.selector ?? expression,
    platform,
  );
  if (!plan || resolved.observation.kind !== 'absent') return resolved;
  if (plan.fallback.observation.kind === 'present') return plan.fallback;
  // A previously absent ID can replace the last tree match between the two reads.
  if (plan.skippedId) {
    const current = await readPlan();
    if (current.selector !== plan.selector || current.fallback.observation.kind === 'present') {
      return { selector: expression, observation: { kind: 'unsettled', matches: 0 } };
    }
  }
  return plan.fallback;
}
