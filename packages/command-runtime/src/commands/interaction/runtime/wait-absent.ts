import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { isUnreadableCaptureContentError } from '@agent-device/contracts/android-snapshot-quality';
import { AppError } from '@agent-device/kernel/errors';
import {
  absenceCaptureOptionRefusal,
  classifyAbsenceObservation,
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
  const capturePolicy = deriveSelectorCapturePolicy();
  return await waitForAbsence({
    runtime,
    options,
    timeoutMs,
    targetLabel: selectorExpression,
    timeoutMessage: `wait absent timed out for selector: ${selectorExpression}`,
    presentError: (observation, evidence) =>
      waitTargetPresentError(selectorExpression, observation, evidence),
    observe: async (signal) => {
      const capture = await operations.captureSnapshot(
        runtime,
        { ...options, signal },
        {
          updateSession: true,
          includeHiddenContentHints: false,
          ...capturePolicy,
        },
      );
      const { observation } = await resolveAbsenceObservationState(
        capture.snapshot,
        selectorExpression,
        runtime.backend.platform,
      );
      return observation;
    },
  });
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
  const capturePolicy = deriveSelectorCapturePolicy();
  const targetLabel = `text ${waitText.text}`;
  return await waitForAbsence({
    runtime,
    options,
    timeoutMs,
    targetLabel,
    timeoutMessage: `wait absent text timed out for text: ${waitText.text}`,
    presentError: (_observation, evidence) =>
      new AppError(
        'COMMAND_FAILED',
        `wait absent text timed out for text ${waitText.text}: text remains present`,
        {
          reason: WAIT_REASONS.targetPresent.reason,
          text: waitText.text,
          ...evidence,
        },
      ),
    observe: async (signal) => {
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
        if (native.found) {
          return {
            kind: 'present',
            matches: 1,
            firstMatch: { role: 'text', text: waitText.text },
          };
        }
      }
      const capture = await operations.captureSnapshot(
        runtime,
        { ...options, signal },
        {
          updateSession: true,
          includeHiddenContentHints: false,
          ...capturePolicy,
        },
      );
      const matches = capture.snapshot.nodes.filter((node) =>
        matchesWaitText(node, waitText.text, runtime.backend.platform),
      );
      return classifyAbsenceObservation(capture.snapshot, matches);
    },
  });
}

async function waitForAbsence<Runtime extends SelectorWaitRuntime>(params: {
  runtime: Runtime;
  options: WaitCommandOptions;
  timeoutMs: number | null | undefined;
  targetLabel: string;
  timeoutMessage: string;
  presentError: (observation: PresentObservation, evidence: WaitFailureEvidence) => AppError;
  observe: (signal: AbortSignal) => Promise<AbsenceObservation>;
}): Promise<Extract<WaitCommandResult, { kind: 'absent' }>> {
  const { runtime, options, timeoutMs, targetLabel, timeoutMessage, presentError, observe } =
    params;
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
        const observation = await observe(signal);
        if (isUnprovableAbsence(observation.kind)) {
          throw absenceObservationError(targetLabel, observation, 'wait');
        }
        return observation;
      } catch (error) {
        if (isUnreadableCaptureContentError(error)) {
          throw absenceUnreadableError(targetLabel, error, 'wait');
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
    throw waitTimeoutError(timeoutMessage, polling, deadline);
  }
  if (present) throw presentError(present, polling.failureEvidence());
  throw waitTimeoutError(timeoutMessage, polling, deadline);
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
