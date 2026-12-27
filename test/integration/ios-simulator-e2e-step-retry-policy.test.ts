import assert from 'node:assert/strict';
import test from 'node:test';

import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { AppError } from '@agent-device/kernel/errors';
import { cliJsonFailureResult, type CliJsonResult } from './cli-json.ts';
import { iosStepOptions } from './ios-simulator-e2e/live-harness.ts';
import {
  isObservationPreventedStepMiss,
  isReissuableObservationMiss,
} from './ios-simulator-e2e/live-step-retry-policy.ts';

// The #2491 retry policy for the iOS live lane, pinned without a simulator: which typed wire
// verdicts the lane may re-issue one step for, and — the closest negatives — which look close but
// must fail at once. The pairing of `retriable: true` with an observation-prevented
// `details.reason` is the miss predicate; neither signal alone activates a re-issue. The step
// must also declare a read, so a verdict hoisted out of a composite never repeats a mutation.

/** A wait failure as the CLI prints it, built through the product's own error normalization. */
function waitFailure(reason: string, retriable: boolean | undefined): CliJsonResult {
  return cliJsonFailureResult(
    new AppError('COMMAND_FAILED', `wait failed: ${reason}`, {
      reason,
      ...(retriable === undefined ? {} : { retriable }),
    }),
  );
}

const OBSERVATION_PREVENTED_REASONS = [
  WAIT_REASONS.captureStalled.reason,
  WAIT_REASONS.runnerRestartExhausted.reason,
  WAIT_REASONS.readinessExhausted.reason,
];

const RUNNER_RESTART_MISS = waitFailure(WAIT_REASONS.runnerRestartExhausted.reason, true);

test('the normalized fixture carries the runner-restart envelope the lane relies on', () => {
  // The predicate reads the verdict at the top level and the reason in details, as run
  // 37356199982 recorded. If CLI normalization moves either signal, this fails first.
  assert.equal(RUNNER_RESTART_MISS.json.success, false);
  assert.equal(RUNNER_RESTART_MISS.json.error.code, 'COMMAND_FAILED');
  assert.equal(RUNNER_RESTART_MISS.json.error.retriable, true);
  assert.equal(RUNNER_RESTART_MISS.json.error.details.reason, 'wait_runner_restart_exhausted');
  assert.equal(RUNNER_RESTART_MISS.json.error.details.retriable, undefined);
});

for (const reason of OBSERVATION_PREVENTED_REASONS) {
  test(`${reason} with the product's retriable verdict re-issues the step`, () => {
    assert.equal(isObservationPreventedStepMiss(waitFailure(reason, true)), true);
  });
}

test('an observation-prevented reason without the product retriable verdict does not re-issue', () => {
  // The negative that keeps the predicate keyed on the conjunction: a response carrying the same
  // reason but marked non-retriable (or carrying no verdict) must not buy a re-issue.
  for (const retriable of [false, undefined]) {
    assert.equal(
      isObservationPreventedStepMiss(waitFailure(WAIT_REASONS.captureStalled.reason, retriable)),
      false,
      `retriable: ${retriable}`,
    );
  }
});

test('a retriable target-absent or deadline-exceeded wait does not re-issue', () => {
  // The screen was readable: the target was not there, or a readable capture consumed the
  // remaining budget. Re-issuing would hide a real absence, so these stay hard failures.
  for (const reason of [WAIT_REASONS.targetAbsent.reason, WAIT_REASONS.deadlineExceeded.reason]) {
    assert.equal(isObservationPreventedStepMiss(waitFailure(reason, true)), false, reason);
  }
});

test('a non-wait retriable failure does not re-issue', () => {
  // A retriable verdict on a response with no wait taxonomy reason (e.g. a leased-busy device on
  // a click) is not evidence that observation of THIS step was prevented.
  const deviceInUse = cliJsonFailureResult(new AppError('DEVICE_IN_USE', 'device is leased'));
  assert.equal(deviceInUse.json.error.retriable, true);
  assert.equal(isObservationPreventedStepMiss(deviceInUse), false);
});

test('a successful step result is never a re-attributable miss', () => {
  const success: CliJsonResult = { json: { success: true }, status: 0, stdout: '', stderr: '' };
  assert.equal(isObservationPreventedStepMiss(success), false);
  assert.equal(isObservationPreventedStepMiss({ ...success, json: undefined, status: 1 }), false);
});

const DECLARED_READ_STEPS: ReadonlyArray<readonly string[]> = [
  ['wait', 'text', 'Home', '3000'],
  ['is', 'visible', 'id="canary"'],
  ['snapshot', '-i'],
  ['keyboard', 'status'],
  ['alert', 'get'],
];

for (const args of DECLARED_READ_STEPS) {
  test(`a declared read (${args.join(' ')}) re-issues on an observation-prevented miss`, () => {
    assert.equal(isReissuableObservationMiss(args, RUNNER_RESTART_MISS), true);
  });
}

// A `replay` failure passes the failed nested step's response through verbatim, so a nested
// wait's verdict reaches the top level of a step that may already have mutated the app. Neither
// composites nor mutations declare a read, so the same response never re-issues them.
const NON_READ_STEPS: ReadonlyArray<readonly string[]> = [
  ['replay', 'fixture.ad'],
  ['test', 'suite-dir'],
  ['click', 'id="automation-open-alert"'],
  ['find', 'text', 'Continue', 'click'],
  ['keyboard', 'dismiss'],
  ['alert', 'accept'],
];

for (const args of NON_READ_STEPS) {
  test(`a step without a declared read (${args.join(' ')}) never re-issues`, () => {
    assert.equal(isReissuableObservationMiss(args, RUNNER_RESTART_MISS), false);
  });
}

test('a declared read still needs the observation-prevented miss to re-issue', () => {
  const targetAbsent = waitFailure(WAIT_REASONS.targetAbsent.reason, true);
  assert.equal(isReissuableObservationMiss(['wait', 'text', 'Home', '3000'], targetAbsent), false);
});

test('the iOS lane runStep scopes its default re-issue to declared reads', () => {
  const policyFor = (args: readonly string[]) =>
    iosStepOptions(args, {}).reattemptInfrastructureMiss;
  assert.equal(policyFor(['wait', 'text', 'Home', '3000'])?.(RUNNER_RESTART_MISS), true);
  assert.equal(policyFor(['replay', 'fixture.ad'])?.(RUNNER_RESTART_MISS), false);
});

test('a caller-owned re-issue policy replaces the iOS lane default', () => {
  const options = iosStepOptions(['wait', 'text', 'Home', '3000'], {
    reattemptInfrastructureMiss: undefined,
  });
  assert.equal(options.reattemptInfrastructureMiss, undefined);
});
