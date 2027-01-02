import type { AgentDeviceBackend } from '@agent-device/contracts/backend';
import type { AgentDeviceRuntime, CommandContext } from '@agent-device/contracts/runtime-contract';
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

export type SelectorCapturePolicy = {
  includeRects: boolean;
  interactiveOnly: boolean;
};

export function deriveSelectorCapturePolicy(predicate?: IsPredicate): SelectorCapturePolicy {
  return {
    includeRects: predicate === 'visible' || predicate === 'hidden',
    interactiveOnly: false,
  };
}

export async function observeAbsence(
  runtime: Pick<AgentDeviceRuntime, 'signal'> & {
    backend: Pick<AgentDeviceBackend, 'platform' | 'readTestIds'>;
  },
  options: CommandContext,
  command: 'is' | 'wait',
  expression: string,
  capture: (policy: SelectorCapturePolicy) => Promise<CapturedSnapshot>,
): Promise<ResolvedAbsenceObservation> {
  const { platform, readTestIds } = runtime.backend;
  const captureFailure = (error: unknown): never => {
    if (command === 'wait' || isRequestCanceledError(error)) throw error;
    throw absenceUnreadableError(expression, error, command);
  };
  const readPlan = async () => {
    if (!readTestIds)
      throw new AppError('UNSUPPORTED_OPERATION', 'Web test ID capture is unavailable.');
    const ids = await readTestIds(toBackendContext(runtime, options));
    return planTestIdAbsence(expression, ids);
  };
  const plan =
    platform === 'web' && selectorContainsKey(expression, 'id')
      ? await readPlan().catch(captureFailure)
      : undefined;
  if (plan && !plan.selector) return plan.fallback;
  const captured = await capture({
    includeRects: plan?.includeRects ?? false,
    interactiveOnly: false,
  }).catch(captureFailure);
  const resolved = await resolveAbsenceObservationState(
    captured.snapshot,
    plan?.selector ?? expression,
    platform,
  );
  if (!plan || resolved.observation.kind !== 'absent') return resolved;
  if (plan.fallback.observation.kind === 'present') return plan.fallback;
  if (!plan.coversCompoundIds(captured.snapshot)) {
    throw absenceUnreadableError(
      expression,
      new AppError('COMMAND_FAILED', 'Snapshot is missing test IDs found on the page.'),
      command,
    );
  }
  // A previously absent ID can replace the last tree match between the two reads.
  if (plan.skippedId) {
    const current = await readPlan().catch(captureFailure);
    if (current.selector !== plan.selector || current.fallback.observation.kind === 'present') {
      return { selector: expression, observation: { kind: 'unsettled', matches: 0 } };
    }
  }
  return plan.fallback;
}
