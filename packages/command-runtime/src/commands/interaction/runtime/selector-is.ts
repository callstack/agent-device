import {
  checkIsPredicate,
  evaluateIsPredicate,
  IS_TEXT_VALUE_REQUIRED_MESSAGE,
  readSelectorAlternatives,
  type IsPredicate,
} from '@agent-device/selectors';
import { resolveSelectorPipeline } from '@agent-device/selectors/selector-pipeline';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { createSnapshotVisibility } from '@agent-device/contracts/snapshot';
import type { AgentDeviceRuntime, CommandContext } from '@agent-device/contracts/runtime-contract';
import { AppError } from '@agent-device/kernel/errors';
import { INTERACTION_ERROR_REASONS } from '@agent-device/selectors/interaction-error';
import type { RuntimeCommand } from '../../runtime-types.ts';
import { assertExpectedResolvedTarget } from './replay-target-guard.ts';
import type { ExpectedResolvedTarget } from './interaction-resolution-request.ts';
import {
  type CapturedSnapshot,
  type SelectorSnapshotOptions,
  captureSelectorSnapshot,
  observationReadFailure,
  refuseClippedText,
  selectorNotFoundFailure,
} from './selector-read-shared.ts';
import { deriveSelectorCapturePolicy, observeAbsence } from './selector-capture-policy.ts';
import { absenceCaptureOptionRefusal } from '@agent-device/selectors/absence-observation';
import { absenceCaptureOptionError } from '@agent-device/selectors/absence-observation-errors';
import { resolveAbsenceObservation } from '@agent-device/selectors/absence-observation-resolution';

export type IsCommandOptions = CommandContext &
  SelectorSnapshotOptions & {
    predicate: IsPredicate;
    selector: string;
    expectedText?: string;
    /** ADR 0012 step 4: replay-only post-resolution guard; see resolution.ts. */
    expectedResolvedTarget?: ExpectedResolvedTarget;
  };

export type IsCommandResult = {
  predicate: IsCommandOptions['predicate'];
  pass: true;
  selector: string;
  matches?: number;
  text?: string;
  selectorChain?: string[];
  /** ADR 0012 decision 3 / #1349: the resolved node and its tree, for record-time evidence (absent for presence-only predicates). */
  node?: SnapshotNode;
  preActionNodes?: SnapshotNode[];
};

export const isCommand: RuntimeCommand<IsCommandOptions, IsCommandResult> = async (
  runtime,
  options,
): Promise<IsCommandResult> => {
  const admitted = checkIsPredicate(options.predicate);
  if (!admitted.ok) throw new AppError(admitted.code, admitted.message, { hint: admitted.hint });
  const predicate = admitted.predicate;
  const selectorExpression = options.selector;
  if (predicate === 'absent') {
    const refusedOption = absenceCaptureOptionRefusal(options);
    if (refusedOption) throw absenceCaptureOptionError(refusedOption);
    const resolved = await observeAbsence(runtime, options, 'is', selectorExpression, (policy) =>
      captureSelectorSnapshot(runtime, options, { updateSession: true, ...policy }),
    );
    return resolveAbsenceObservation(resolved, selectorExpression);
  }
  if (predicate === 'text' && !options.expectedText) {
    throw new AppError('INVALID_ARGS', IS_TEXT_VALUE_REQUIRED_MESSAGE);
  }
  const capture = await captureSelectorSnapshot(runtime, options, {
    updateSession: true,
    ...deriveSelectorCapturePolicy(predicate),
  });
  if (predicate === 'exists')
    return await resolveExistsPredicate(runtime, capture, selectorExpression);
  return await resolveAssertedPredicate(runtime, options, capture, predicate, selectorExpression);
};

async function resolveExistsPredicate(
  runtime: AgentDeviceRuntime,
  capture: CapturedSnapshot,
  selectorExpression: string,
): Promise<IsCommandResult> {
  const matched = await resolveSelectorPipeline(
    SELECTOR_PIPELINE_POLICIES.readAny,
    capture.snapshot.nodes,
    selectorExpression,
    { platform: runtime.backend.platform },
  );
  if (matched.kind !== 'target') {
    throw selectorNotFoundFailure(selectorExpression, { unique: false });
  }
  return {
    predicate: 'exists',
    pass: true,
    selector: matched.selector,
    matches: matched.matches,
    selectorChain: readSelectorAlternatives(selectorExpression),
  };
}

async function resolveAssertedPredicate(
  runtime: AgentDeviceRuntime,
  options: IsCommandOptions,
  capture: CapturedSnapshot,
  predicate: Exclude<IsPredicate, 'exists' | 'absent'>,
  selectorExpression: string,
): Promise<IsCommandResult> {
  const outcome = await resolveSelectorPipeline(
    predicate === 'text'
      ? SELECTOR_PIPELINE_POLICIES.readText
      : SELECTOR_PIPELINE_POLICIES.readUnique,
    capture.snapshot.nodes,
    selectorExpression,
    { platform: runtime.backend.platform },
    {
      onResolved: (node, nodes) =>
        assertExpectedResolvedTarget(node, nodes, options.expectedResolvedTarget, 'is'),
    },
  );
  if (outcome.kind !== 'target') {
    throw observationReadFailure({
      outcome,
      selectorExpression,
      command: 'is',
      details: {
        predicate: predicate,
        selector: selectorExpression,
      },
    });
  }
  if (predicate === 'text') refuseClippedText(outcome.node);
  const result = evaluateIsPredicate({
    predicate,
    node: outcome.node,
    visibility: createSnapshotVisibility(capture.snapshot.nodes),
    expectedText: options.expectedText,
    platform: runtime.backend.platform,
  });
  if (!result.pass) {
    throw new AppError(
      'COMMAND_FAILED',
      `is ${predicate} failed for selector ${outcome.selector}: ${result.details}`,
      {
        command: 'is',
        reason: INTERACTION_ERROR_REASONS.predicateFailed.reason,
        predicate: predicate,
        selector: outcome.selector,
        predicateDetails: result.details,
      },
    );
  }
  return {
    predicate,
    pass: true,
    selector: outcome.selector,
    ...(predicate === 'text' ? { text: result.actualText } : {}),
    selectorChain: readSelectorAlternatives(selectorExpression),
    node: outcome.node,
    preActionNodes: capture.snapshot.nodes,
  };
}
