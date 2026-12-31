import { AppError } from '@agent-device/kernel/errors';
import { TAP_KEYBOARD_OCCLUDES_TARGET_REASON } from '@agent-device/contracts/tap-keyboard-occlusion';
import { stripUndefined } from './shared.ts';
import { isMaestroTestFailure, maestroTestFailure } from './compatibility-errors.ts';
import { isMaestroConditionTruthy } from './engine-truthiness.ts';
import {
  MAESTRO_COMPATIBILITY_PRESETS,
  type MaestroCompatibilityTimingPolicy,
} from './compatibility-policy.ts';
import type { MaestroExecutionContext } from './engine-context.ts';
import {
  assertMaestroScriptsTrusted,
  checkpointMaestroCancellation,
  conditionTruthMatches,
  observationConditions,
  readIterationCount,
  resolveCommand,
  resolveNumeric,
} from './engine-flow.ts';
import { maestroCommandRequiresSettledPredecessor } from './runtime-port-commands.ts';
import type { MaestroRunFlowCondition } from './program-ir.ts';
import type {
  MaestroEngineOptions,
  MaestroEngineEvent,
  MaestroObservation,
  MaestroObservationCondition,
  MaestroRuntimeCommand,
  MaestroRuntimePort,
  MaestroRuntimeResult,
} from './engine-types.ts';
import type {
  MaestroReplayPlan,
  MaestroReplayPlanOpaqueStep,
  MaestroReplayPlanStep,
} from './replay-plan-types.ts';

export type MaestroReplayPlanExecutionState = {
  readonly plan: MaestroReplayPlan;
  readonly port: MaestroRuntimePort;
  readonly options: MaestroEngineOptions;
  readonly context: MaestroExecutionContext;
  readonly timing: MaestroCompatibilityTimingPolicy;
  readonly artifacts: Set<string>;
  readonly warnings: string[];
  executed: number;
  skipped: number;
  lastInteractionAt: number;
  interactions: number;
};

type PlanStepFailure = {
  readonly kind: 'maestroPlanStepFailure';
  readonly error: unknown;
  readonly source: MaestroReplayPlanStep['source'];
  readonly command?: MaestroEngineEvent['command'];
};

export async function executeMaestroReplayPlanStep(
  step: MaestroReplayPlanStep,
  state: MaestroReplayPlanExecutionState,
): Promise<MaestroRuntimeResult | undefined> {
  checkpointMaestroCancellation(state.options.signal);
  try {
    return await withStepScopes(step, state.context, async () => {
      return await executeStep(step, state);
    });
  } catch (error) {
    throw asMaestroReplayPlanStepFailure(error, step);
  }
}

async function executeStep(
  step: MaestroReplayPlanStep,
  state: MaestroReplayPlanExecutionState,
): Promise<MaestroRuntimeResult | undefined> {
  if (step.kind === 'command') {
    return await executeOptionalCommand(step.command, step.appId, state);
  }
  const interactionsAtStart = state.interactions;
  await executeOpaqueStep(step, state);
  if (state.interactions !== interactionsAtStart) recordInteraction(state);
  return undefined;
}

async function executeOptionalCommand(
  rawCommand: MaestroRuntimeCommand,
  appId: string | undefined,
  state: MaestroReplayPlanExecutionState,
): Promise<MaestroRuntimeResult | undefined> {
  if (rawCommand.kind === 'evalScript') {
    return await executeEvalScript(rawCommand, state);
  }
  if (rawCommand.kind === 'runScript') {
    assertMaestroScriptsTrusted(state.options, 'runScript');
  }
  const command = resolveCommand(rawCommand, state.context);
  try {
    const result = await executeResolvedCommand(command, appId, state);
    if (isMaestroInteraction(command)) recordInteraction(state);
    return result;
  } catch (error) {
    checkpointMaestroCancellation(state.options.signal);
    if (isOptionalCommand(command) && isMaestroTestFailure(error)) {
      state.warnings.push(formatOptionalWarning(command, error));
      state.skipped += 1;
      return undefined;
    }
    throw commandFailure(error, command);
  }
}

/** Whether Maestro's `Orchestra.executeCommand` returns `mutating`. It counts every script. */
function isMaestroInteraction(command: MaestroRuntimeCommand): boolean {
  return maestroCommandRequiresSettledPredecessor(command) || command.kind === 'runScript';
}

function recordInteraction(state: MaestroReplayPlanExecutionState): void {
  state.lastInteractionAt = (state.options.now ?? Date.now)();
  state.interactions += 1;
}

/** What is left of a wait that counts from the last interaction. */
function remainingSinceInteraction(
  timeoutMs: number,
  state: MaestroReplayPlanExecutionState,
): number {
  const elapsedMs = (state.options.now ?? Date.now)() - state.lastInteractionAt;
  return Math.max(0, timeoutMs - elapsedMs);
}

function formatOptionalWarning(command: MaestroRuntimeCommand, error: unknown): string {
  const source = `${command.source.path ? `${command.source.path}:` : ''}line ${command.source.line}`;
  const message = error instanceof AppError ? error.message : String(error);
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  const suffix = reason === TAP_KEYBOARD_OCCLUDES_TARGET_REASON ? ` (${reason})` : '';
  return `Optional Maestro ${command.kind} skipped at ${source}: ${message}${suffix}`;
}

function isOptionalCommand(command: MaestroRuntimeCommand): boolean {
  return 'optional' in command && command.optional === true;
}

async function executeEvalScript(
  command: Extract<MaestroRuntimeCommand, { kind: 'evalScript' }>,
  state: MaestroReplayPlanExecutionState,
): Promise<undefined> {
  // ponytail: function-scoped import keeps engine-eval-script (and node:vm) out of the maestro eager closure.
  const { evaluateMaestroEvalScript } = await import('./engine-eval-script.ts');
  assertMaestroScriptsTrusted(state.options, 'evalScript');
  const outputEnv = await evaluateMaestroEvalScript(command.script, state.context.values);
  state.context.replaceOutput(outputEnv);
  recordInteraction(state);
  state.executed += 1;
  return undefined;
}

async function executeResolvedCommand(
  command: MaestroRuntimeCommand,
  appId: string | undefined,
  state: MaestroReplayPlanExecutionState,
): Promise<MaestroRuntimeResult | undefined> {
  switch (command.kind) {
    case 'assertVisible':
      await requireObservation(
        { kind: 'visible', selector: command.target },
        state.timing.assertVisibleTimeoutMs,
        state,
      );
      state.executed += 1;
      return undefined;
    case 'assertNotVisible':
      await requireObservation(
        { kind: 'notVisible', selector: command.target },
        state.timing.assertNotVisibleTimeoutMs,
        state,
      );
      state.executed += 1;
      return undefined;
    case 'assertTrue':
      if (!isMaestroConditionTruthy(command.condition)) {
        throw maestroTestFailure(
          `Maestro assertTrue condition was falsy: ${JSON.stringify(command.condition)}`,
        );
      }
      state.executed += 1;
      return undefined;
    case 'extendedWaitUntil':
      await requireObservation(
        readExtendedWaitCondition(command),
        resolveNumeric(command.timeout, 'extendedWaitUntil.timeout') ??
          state.timing.extendedWaitUntilTimeoutMs,
        state,
      );
      state.executed += 1;
      return undefined;
    default:
      return await executeRuntimeCommand(command, appId, state);
  }
}

async function executeRuntimeCommand(
  command: MaestroRuntimeCommand,
  appId: string | undefined,
  state: MaestroReplayPlanExecutionState,
): Promise<MaestroRuntimeResult> {
  const request = stripUndefined({
    command,
    env: state.context.values,
    appId: appId === undefined ? undefined : state.context.resolve(appId),
    generation: state.context.generation,
    invalidateObservation: state.context.invalidateObservation,
    cachedObservation: state.context.observation,
    targetTimeoutMs: isOptionalCommand(command)
      ? remainingSinceInteraction(
          MAESTRO_COMPATIBILITY_PRESETS.command.optionalTargetLookupTimeoutMs,
          state,
        )
      : MAESTRO_COMPATIBILITY_PRESETS.command.targetLookupTimeoutMs,
    signal: state.options.signal,
  });
  const result = await state.port.execute(request);
  checkpointMaestroCancellation(state.options.signal);
  if (result.observation) state.context.recordObservation(result.observation);
  if (result.outputEnv) state.context.merge(result.outputEnv);
  result.artifactPaths?.forEach((entry) => state.artifacts.add(entry));
  state.executed += 1;
  return result;
}

async function executeOpaqueStep(
  step: MaestroReplayPlanOpaqueStep,
  state: MaestroReplayPlanExecutionState,
): Promise<void> {
  const command = step.command;
  switch (command.kind) {
    case 'runFlow':
      if (command.when && !(await conditionMatches(command.when, 'runFlow.when', state))) {
        state.skipped += 1;
        return;
      }
      state.executed += 1;
      await executeNestedSteps(step.body, state);
      return;
    case 'repeat':
      state.executed += 1;
      await executeRepeat(step.body, command.times, command.while, state);
      return;
    case 'retry': {
      const retries = Math.min(
        readIterationCount(command.maxRetries, 1, state.context, 'retry.maxRetries'),
        MAESTRO_COMPATIBILITY_PRESETS.control.retryMaxRetries,
      );
      state.executed += 1;
      await executeRetry(step.body, retries, state);
      return;
    }
  }
}

async function executeNestedSteps(
  steps: readonly MaestroReplayPlanStep[],
  state: MaestroReplayPlanExecutionState,
): Promise<void> {
  await executeMaestroReplayPlanSteps(steps, state, 0, async (step) => {
    await executeMaestroReplayPlanStep(step, state);
  });
}

export async function executeMaestroReplayPlanSteps(
  steps: readonly MaestroReplayPlanStep[],
  state: MaestroReplayPlanExecutionState,
  startIndex: number,
  execute: (step: MaestroReplayPlanStep, index: number) => Promise<void>,
): Promise<void> {
  const interactionsBefore: number[] = [];
  for (let index = startIndex; index < steps.length; index += 1) {
    const step = steps[index]!;
    interactionsBefore[index] = state.interactions;
    await execute(step, index);
    for (const length of step.endsFlowsOfLength ?? []) {
      // A resumed run can start inside the flow.
      const flowStart = Math.max(startIndex, index + 1 - length);
      if (state.interactions !== interactionsBefore[flowStart]) recordInteraction(state);
    }
  }
}

async function executeRepeat(
  steps: readonly MaestroReplayPlanStep[],
  times: number | string | undefined,
  condition: MaestroRunFlowCondition | undefined,
  state: MaestroReplayPlanExecutionState,
): Promise<void> {
  const maxIterations =
    times === undefined && condition
      ? Number.POSITIVE_INFINITY
      : readIterationCount(times, 0, state.context, 'repeat.times');
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    // A synchronous body (e.g. only evalScript) would otherwise starve cancellation timers.
    await new Promise((resolve) => setImmediate(resolve));
    checkpointMaestroCancellation(state.options.signal);
    if (condition && !(await conditionMatches(condition, 'repeat.while', state))) return;
    await executeNestedSteps(steps, state);
  }
}

async function executeRetry(
  steps: readonly MaestroReplayPlanStep[],
  maxRetries: number,
  state: MaestroReplayPlanExecutionState,
): Promise<void> {
  let failure: PlanStepFailure | undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    checkpointMaestroCancellation(state.options.signal);
    try {
      await executeNestedSteps(steps, state);
      return;
    } catch (error) {
      checkpointMaestroCancellation(state.options.signal);
      if (!isMaestroTestFailure(unwrapMaestroReplayPlanStepFailure(error))) throw error;
      failure = asMaestroReplayPlanStepFailure(error, steps[0]);
    }
  }
  if (failure) throw failure;
  throw new AppError('COMMAND_FAILED', 'Maestro retry commands failed.');
}

async function conditionMatches(
  condition: MaestroRunFlowCondition,
  field: 'runFlow.when' | 'repeat.while',
  state: MaestroReplayPlanExecutionState,
): Promise<boolean> {
  if (condition.platform && condition.platform !== state.options.platform) return false;
  if (
    !(await conditionTruthMatches(condition.true, `${field}.true`, state.context, state.options))
  ) {
    return false;
  }
  for (const observation of observationConditions(condition, state.context)) {
    checkpointMaestroCancellation(state.options.signal);
    const timeoutMs = remainingSinceInteraction(state.timing.runFlowConditionTimeoutMs, state);
    if (!(await observe(observation, timeoutMs, state)).matched) {
      return false;
    }
  }
  return true;
}

async function requireObservation(
  condition: MaestroObservationCondition,
  timeoutMs: number,
  state: MaestroReplayPlanExecutionState,
): Promise<void> {
  if (!(await observe(condition, timeoutMs, state)).matched) {
    throw maestroTestFailure(`Maestro ${condition.kind} condition did not match.`);
  }
}

async function observe(
  condition: MaestroObservationCondition,
  timeoutMs: number,
  state: MaestroReplayPlanExecutionState,
): Promise<MaestroObservation> {
  const request = {
    condition,
    timeoutMs,
    generation: state.context.generation,
    env: state.context.values,
    ...(state.context.observation ? { cachedObservation: state.context.observation } : {}),
    ...(state.options.signal ? { signal: state.options.signal } : {}),
  };
  const observation = await state.port.observe(request);
  checkpointMaestroCancellation(state.options.signal);
  state.context.recordObservation(observation);
  return observation;
}

function readExtendedWaitCondition(
  command: Extract<MaestroRuntimeCommand, { kind: 'extendedWaitUntil' }>,
): MaestroObservationCondition {
  if (command.visible) return { kind: 'visible', selector: command.visible };
  if (command.notVisible) return { kind: 'notVisible', selector: command.notVisible };
  throw new AppError('INVALID_ARGS', 'Maestro extendedWaitUntil requires one condition.');
}

async function withStepScopes<T>(
  step: MaestroReplayPlanStep,
  context: MaestroExecutionContext,
  callback: () => Promise<T>,
): Promise<T> {
  const leaves = step.scopes.map((scope) => context.enter({ ...scope }));
  try {
    return await callback();
  } finally {
    for (let index = leaves.length - 1; index >= 0; index -= 1) leaves[index]!();
  }
}

export function asMaestroReplayPlanStepFailure(
  error: unknown,
  step: MaestroReplayPlanStep | undefined,
): PlanStepFailure {
  if (isPlanStepFailure(error)) return error;
  const source = step?.source ?? { line: 1 };
  return {
    kind: 'maestroPlanStepFailure',
    error: withSource(error, step?.command),
    source,
    ...(step ? { command: step.command } : {}),
  };
}

function commandFailure(error: unknown, command: MaestroRuntimeCommand): PlanStepFailure {
  return {
    kind: 'maestroPlanStepFailure',
    error: withSource(error, command),
    source: command.source,
    command,
  };
}

function isPlanStepFailure(value: unknown): value is PlanStepFailure {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'maestroPlanStepFailure',
  );
}

export function unwrapMaestroReplayPlanStepFailure(error: unknown): unknown {
  return isPlanStepFailure(error) ? error.error : error;
}

function withSource(error: unknown, command: MaestroEngineEvent['command'] | undefined): unknown {
  if (!(error instanceof AppError) || !command || /\bline \d+\b/.test(error.message)) return error;
  const path = command.source.path ? `${command.source.path}:` : '';
  return new AppError(
    error.code,
    `${error.message} (${path}line ${command.source.line})`,
    error.details,
  );
}
