import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { isUnreadableCaptureContentError } from '@agent-device/contracts/android-snapshot-quality';
import { AppError } from '@agent-device/kernel/errors';
import {
  absenceCaptureOptionRefusal,
  isUnprovableAbsence,
  type AbsenceObservation,
} from '@agent-device/selectors/absence-observation';
import {
  absenceCaptureOptionError,
  absenceObservationError,
  absenceUnreadableError,
} from '@agent-device/selectors/absence-observation-errors';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import { observeAbsence } from './selector-capture-policy.ts';
import { checkWaitText, matchesWaitText } from '@agent-device/selectors';
import { deriveSelectorCapturePolicy } from './selector-capture-policy.ts';
import type {
  SelectorWaitOperations,
  SelectorWaitRuntime,
  WaitCommandOptions,
  WaitCommandResult,
} from './selector-wait.ts';
import {
  createWaitPolling,
  isSelfReportedWaitDeadline,
  type WaitFailureEvidence,
  waitTimeoutError,
  type WaitPollDeadline,
} from './wait-polling.ts';

type PresentObservation = Extract<AbsenceObservation, { kind: 'present' }>;

export async function waitForAbsent<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  selectorExpression: string,
  timeoutMs: number | null | undefined,
): Promise<Extract<WaitCommandResult, { kind: 'absent' }>> {
  const refusedOption = absenceCaptureOptionRefusal(options);
  if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');

  const polling = createWaitPolling(runtime, options, timeoutMs, SELECTOR_PIPELINE_POLICIES.wait, {
    isUnreadableError: isWaitAbsentUnreadableError,
    preserveUnreadableOnStall: true,
  });
  let present: PresentObservation | undefined;
  let deadline: WaitPollDeadline | undefined;

  while (polling.hasTimeRemaining()) {
    const poll = await polling.capture(async (signal) => {
      try {
        const context = { ...options, signal };
        const { observation } = await observeAbsence(
          runtime,
          context,
          'wait',
          selectorExpression,
          (policy) =>
            operations.captureSnapshot(runtime, context, {
              updateSession: true,
              includeHiddenContentHints: false,
              ...policy,
            }),
        );
        if (isUnprovableAbsence(observation.kind)) {
          throw absenceObservationError(selectorExpression, observation, 'wait');
        }
        return observation;
      } catch (error) {
        if (isUnreadableCaptureContentError(error)) {
          throw absenceUnreadableError(selectorExpression, error, 'wait');
        }
        throw error;
      }
    });

    if (poll.timedOut) {
      deadline = poll.deadline;
      break;
    }
    const observation = poll.value;
    if (observation?.kind === 'absent') {
      return { kind: 'absent', waitedMs: polling.waitedMs() };
    }
    if (observation?.kind === 'present') present = observation;
    await polling.sleepUntilNextPoll();
  }

  // A self-reported deadline cause is authoritative even when an earlier readable
  // poll saw the target. Returning stale target-present evidence would hide the
  // retriable cause and make callers stop retrying for the wrong reason.
  if (isSelfReportedWaitDeadline(deadline)) {
    throw waitTimeoutError(
      `wait absent timed out for selector: ${selectorExpression}`,
      polling,
      deadline,
    );
  }
  if (present) throw waitTargetPresentError(selectorExpression, present, polling.failureEvidence());
  throw waitTimeoutError(
    `wait absent timed out for selector: ${selectorExpression}`,
    polling,
    deadline,
  );
}

export async function waitForAbsentText<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  text: string,
  timeoutMs: number | null | undefined,
): Promise<Extract<WaitCommandResult, { kind: 'absent' }>> {
  const waitText = checkWaitText(text);
  if (!waitText.ok) throw new AppError(waitText.code, waitText.message);
  const refusedOption = absenceCaptureOptionRefusal(options);
  if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');

  const polling = createWaitPolling(runtime, options, timeoutMs, SELECTOR_PIPELINE_POLICIES.wait, {
    isUnreadableError: isWaitAbsentUnreadableError,
    preserveUnreadableOnStall: true,
  });
  let present = false;
  let deadline: WaitPollDeadline | undefined;

  while (polling.hasTimeRemaining()) {
    const poll = await polling.capture(async (signal) => {
      try {
        if (runtime.backend.findText) {
          const native = await runtime.backend.findText(
            {
              session: options.session,
              requestId: options.requestId,
              signal,
              metadata: options.metadata,
            },
            waitText.text,
          );
          if (native.found) return true;
        }
        const capture = await operations.captureSnapshot(
          runtime,
          { ...options, signal },
          {
            updateSession: true,
            includeHiddenContentHints: false,
            ...deriveSelectorCapturePolicy(),
          },
        );
        return capture.snapshot.nodes.some((node) =>
          matchesWaitText(node, waitText.text, runtime.backend.platform),
        );
      } catch (error) {
        if (isUnreadableCaptureContentError(error)) {
          throw absenceUnreadableError(`text ${waitText.text}`, error, 'wait');
        }
        throw error;
      }
    });
    if (poll.timedOut) {
      deadline = poll.deadline;
      break;
    }
    if (poll.value === false) return { kind: 'absent', waitedMs: polling.waitedMs() };
    if (poll.value === true) present = true;
    await polling.sleepUntilNextPoll();
  }

  if (isSelfReportedWaitDeadline(deadline)) {
    throw waitTimeoutError(`wait absent text timed out for text: ${waitText.text}`, polling, deadline);
  }
  if (present) {
    throw new AppError(
      'COMMAND_FAILED',
      `wait absent text timed out for text ${waitText.text}: text remains present`,
      {
        reason: WAIT_REASONS.targetPresent.reason,
        text: waitText.text,
        ...polling.failureEvidence(),
      },
    );
  }
  throw waitTimeoutError(`wait absent text timed out for text: ${waitText.text}`, polling, deadline);
}

function waitTargetPresentError(
  selector: string,
  observation: PresentObservation,
  evidence: WaitFailureEvidence,
): AppError {
  const multiple = observation.matches !== 1;
  return new AppError(
    'COMMAND_FAILED',
    `wait absent timed out for selector ${selector}: ${observation.matches} match${multiple ? 'es' : ''} remain`,
    {
      reason: WAIT_REASONS.targetPresent.reason,
      selector,
      ...evidence,
      matches: observation.matches,
      firstMatch: observation.firstMatch,
    },
  );
}

function isWaitAbsentUnreadableError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const details = error.details;
  return (
    details?.command === 'wait' &&
    details.predicate === 'absent' &&
    (isUnprovableAbsence(details.observation) || details.observation === 'unreadable')
  );
}
