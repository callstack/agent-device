import { resolveCommandRecordingEffect } from '@agent-device/command-registry/registry';
import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { parseArgs } from '../../../src/cli/parser/args.ts';
import type { CliJsonResult } from '../cli-json.ts';

// These wait verdicts indicate that capture or readiness prevented observation.
const OBSERVATION_PREVENTED_WAIT_REASONS: ReadonlySet<string> = new Set([
  WAIT_REASONS.captureStalled.reason,
  WAIT_REASONS.runnerRestartExhausted.reason,
  WAIT_REASONS.readinessExhausted.reason,
]);

/** Requires both a retriable verdict and a typed prevented-observation reason.
 * Readable absence, deadline exhaustion, and non-wait failures cannot repeat here.
 */
export function isObservationPreventedStepMiss(result: CliJsonResult): boolean {
  const error = result.json?.error;
  if (!error || result.status === 0) return false;
  return error.retriable === true && OBSERVATION_PREVENTED_WAIT_REASONS.has(error.details?.reason);
}

/**
 * Re-issues only a step whose command declares a read (`observes-app`) and whose own response is
 * an observation-prevented miss. A composite such as `replay` passes a nested step's response
 * through verbatim, so its verdict can surface after earlier nested mutations; neither composites
 * nor mutations declare a read, so that verdict never repeats them.
 */
export function isReissuableObservationMiss(
  args: readonly string[],
  result: CliJsonResult,
): boolean {
  return isObservationPreventedStepMiss(result) && declaresAppRead(args);
}

// Runs only after the CLI answered with a typed wait verdict, so the args already parsed there.
function declaresAppRead(args: readonly string[]): boolean {
  const { command, positionals, flags } = parseArgs([...args]);
  return (
    command !== null &&
    resolveCommandRecordingEffect({ command, positionals, flags }) === 'observes-app'
  );
}
