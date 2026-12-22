import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { type CliJsonResult, formatResultDebug, runBuiltCliJson } from '../cli-json.ts';
import { collectFailedStepEvidence, type FailedStepEvidence } from './failed-step-evidence.ts';

export type StepRecord = {
  accepted: boolean;
  command: string;
  commandName?: string;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
  scenario: string;
  status: number;
  step: string;
};

export type ScenarioTiming = {
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  id: string;
};

export type LiveRunCli = (
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: { timeoutMs?: number },
) => Promise<CliJsonResult>;

export type LiveDeviceContext<BehaviorId extends string> = {
  artifactDir: string;
  behaviorEvidence: Partial<Record<BehaviorId, string[]>>;
  commandEvidence: Record<string, string[]>;
  completedScenarios: string[];
  currentScenario: string;
  env: NodeJS.ProcessEnv;
  session: string;
  sessionOpen: boolean;
  startedAtMs: number;
  stepHistory: StepRecord[];
  timings: ScenarioTiming[];
};

export type LiveScenario<Context> = {
  id: string;
  run: (context: Context) => Promise<void>;
};

type HarnessOptions<Context, BehaviorId extends string> = {
  behaviorsForScenario: (scenarioId: string) => readonly BehaviorId[];
  commandsForScenario: (scenarioId: string) => readonly string[];
  commonFlags: (context: Context, args: readonly string[]) => string[];
  /** CLI runner injection: the seam tests use to script a device for a scenario. */
  runCli?: LiveRunCli;
  /**
   * Platform-owned device facts for a failed step (rotation state, whether the app process is
   * alive, crash logs), read outside agent-device so they describe the device even when the CLI
   * path is what failed. Best-effort: a throw or undefined records nothing.
   */
  deviceEvidence?: (context: Context) => Promise<string | undefined>;
  /** Bound for `deviceEvidence` as a group. A platform that adds probes raises this with them. */
  deviceEvidenceTimeoutMs?: number;
  writeCoverageReport: (context: Context) => void;
};

export type RunStepOptions = {
  /** Observes each issued result without changing its verdict; observer failures are ignored. */
  observeResult?: (result: CliJsonResult) => void;
  allowFailure?: boolean;
  commonFlags?: boolean;
  expectFailure?: boolean;
  /**
   * A platform's typed classifier for a failed step whose result says the DEVICE prevented the
   * observation rather than the product answering wrongly (a wait whose own `details.reason` is
   * an observation-prevented verdict). When it answers true, the step is re-issued and only the
   * last attempt is asserted, so one runner restart or bridge rebuild costs a repeat of the wait,
   * not the job. A step that already owns a miss policy (`allowFailure` / `expectFailure`) never
   * gets this layer under it, and a miss the classifier refuses fails exactly as before.
   */
  reattemptInfrastructureMiss?: (result: CliJsonResult) => boolean;
  timeoutMs?: number;
};

/** Prefixes the one stderr line, a JSON object, written per miss that a re-issue absorbed. */
export const ABSORBED_MISS_MARKER = 'live-e2e absorbed-miss';

/** Issues one step gets when its own miss says infrastructure prevented the observation. */
const INFRASTRUCTURE_MISS_ISSUES = 2;

/**
 * The re-issue policy a step runs under. A step that already owns a miss policy is issued once:
 * its caller reads the failed result or expects failure, and a silent second issue would rewrite
 * what that policy observed.
 */
function reattemptPolicyFor(
  stepOptions: RunStepOptions,
): ((result: CliJsonResult) => boolean) | undefined {
  return stepOptions.allowFailure === true || stepOptions.expectFailure === true
    ? undefined
    : stepOptions.reattemptInfrastructureMiss;
}

/** Whether this failed issue of the step is one the platform policy re-issues instead of asserting. */
function willReissueMiss(
  result: CliJsonResult,
  reattempt: ((result: CliJsonResult) => boolean) | undefined,
  issue: number,
): boolean {
  return (
    result.status !== 0 &&
    reattempt !== undefined &&
    issue < INFRASTRUCTURE_MISS_ISSUES &&
    reattempt(result)
  );
}

/** Writes one countable line for a miss that a passing re-issue absorbed, keyed on its typed verdict. */
function reportAbsorbedMiss(scenario: string, step: string, miss: CliJsonResult): void {
  const error = miss.json?.error;
  const payload = {
    reason: error?.details?.reason ?? null,
    retriable: error?.retriable ?? null,
    scenario,
    step,
  };
  process.stderr.write(`${ABSORBED_MISS_MARKER} ${JSON.stringify(payload)}\n`);
}

export function createLiveDeviceContext<BehaviorId extends string>(options: {
  artifactRoot: string;
  session: string;
}): LiveDeviceContext<BehaviorId> {
  const runId = `${Date.now()}-${process.pid}`;
  const artifactDir = path.resolve(options.artifactRoot, runId);
  fs.mkdirSync(artifactDir, { recursive: true });
  return {
    artifactDir,
    behaviorEvidence: {},
    commandEvidence: {},
    completedScenarios: [],
    currentScenario: 'bootstrap',
    env: process.env,
    session: options.session,
    sessionOpen: false,
    startedAtMs: Date.now(),
    stepHistory: [],
    timings: [],
  };
}

export function createLiveDeviceHarness<
  Context extends LiveDeviceContext<BehaviorId>,
  BehaviorId extends string,
>(options: HarnessOptions<Context, BehaviorId>) {
  const reportedFailures = new WeakSet<Error>();

  async function runScenario(context: Context, scenario: LiveScenario<Context>): Promise<void> {
    context.currentScenario = scenario.id;
    const commandCounts = evidenceCounts(
      options.commandsForScenario(scenario.id),
      context.commandEvidence,
    );
    const behaviorCounts = evidenceCounts(
      options.behaviorsForScenario(scenario.id),
      context.behaviorEvidence,
    );
    const startedAt = Date.now();
    try {
      await scenario.run(context);
      assertNewEvidence(
        scenario.id,
        options.commandsForScenario(scenario.id),
        context.commandEvidence,
        commandCounts,
      );
      assertNewEvidence(
        scenario.id,
        options.behaviorsForScenario(scenario.id),
        context.behaviorEvidence,
        behaviorCounts,
      );
      context.completedScenarios.push(scenario.id);
    } catch (error) {
      await recordFailure(context, error);
      throw error;
    } finally {
      const endedAtMs = Date.now();
      context.timings.push({
        id: scenario.id,
        startedAtMs: startedAt,
        endedAtMs,
        durationMs: endedAtMs - startedAt,
      });
      options.writeCoverageReport(context);
    }
  }

  async function recordFailure(context: Context, error: unknown): Promise<void> {
    if (error instanceof Error && reportedFailures.has(error)) return;
    try {
      const evidence = await captureFailedStepEvidence(context);
      writeFailureReport(
        context,
        error instanceof Error ? (error.stack ?? error.message) : String(error),
        evidence,
      );
    } catch {
      // Artifact I/O is best-effort and must not replace the scenario failure.
    }
  }

  function writeFailureReport(
    context: Context,
    description: string,
    evidence: FailedStepEvidence,
  ): string {
    const message = [
      description,
      `scenario: ${context.currentScenario}`,
      `artifacts: ${context.artifactDir}`,
      `screenshot: ${evidence.screenshotPath ?? '(capture failed)'}`,
      `snapshot: ${evidence.snapshotPath ?? '(capture failed)'}`,
      `device: ${evidence.devicePath ?? '(not collected)'}`,
    ].join('\n');
    fs.writeFileSync(path.join(context.artifactDir, 'failed-step.txt'), message);
    return message;
  }

  async function runStep(
    context: Context,
    step: string,
    args: string[],
    stepOptions: RunStepOptions = {},
  ): Promise<CliJsonResult> {
    const reattempt = reattemptPolicyFor(stepOptions);
    let reissuedMiss: CliJsonResult | undefined;
    for (let issue = 1; ; issue += 1) {
      const issuedStep = issue === 1 ? step : `${step} (re-issue after observation-prevented miss)`;
      const { result, fullArgs } = await issueStep(context, issuedStep, args, stepOptions);
      // A miss the policy will re-issue keeps its step record but writes no failure evidence and
      // keeps its error to itself: the evidence and the verdict belong to the final issue, which
      // is the only outcome this step is judged on.
      if (willReissueMiss(result, reattempt, issue)) {
        reissuedMiss = result;
        continue;
      }
      await assertStepOutcome(
        context,
        issuedStep,
        fullArgs,
        result,
        stepOptions.expectFailure === true && result.status !== 0,
        stepOptions,
      );
      if (reissuedMiss !== undefined)
        reportAbsorbedMiss(context.currentScenario, step, reissuedMiss);
      return result;
    }
  }

  async function issueStep(
    context: Context,
    step: string,
    args: string[],
    stepOptions: RunStepOptions,
  ): Promise<{ result: CliJsonResult; fullArgs: string[] }> {
    const fullArgs = buildStepArgs(context, args, stepOptions);
    const startedAt = Date.now();
    const result = await (options.runCli ?? runBuiltCliJson)(fullArgs, context.env, {
      timeoutMs: stepOptions.timeoutMs,
    });
    const failedAsExpected = stepOptions.expectFailure === true && result.status !== 0;
    recordStep(context, {
      accepted: result.status === 0 || failedAsExpected,
      command: `agent-device ${fullArgs.join(' ')}`,
      commandName: args[0],
      durationMs: Date.now() - startedAt,
      errorCode: stringValue(result.json?.error?.code),
      errorMessage: stringValue(result.json?.error?.message),
      scenario: context.currentScenario,
      status: result.status,
      step,
    });
    updateSessionState(context, args[0], result.status);
    try {
      stepOptions.observeResult?.(result);
    } catch {}
    return { result, fullArgs };
  }

  function buildStepArgs(
    context: Context,
    args: readonly string[],
    stepOptions: RunStepOptions,
  ): string[] {
    return stepOptions.commonFlags === false ? withJson(args) : options.commonFlags(context, args);
  }

  function recordStep(context: Context, record: StepRecord): void {
    context.stepHistory.push(record);
    writeStepHistory(context);
  }

  async function assertStepOutcome(
    context: Context,
    step: string,
    fullArgs: string[],
    result: CliJsonResult,
    failedAsExpected: boolean,
    stepOptions: RunStepOptions,
  ): Promise<void> {
    const unexpectedFailure =
      result.status !== 0 && !failedAsExpected && stepOptions.allowFailure !== true;
    if (unexpectedFailure) {
      const evidence = await captureFailedStepEvidence(context);
      const message = writeFailureReport(
        context,
        formatResultDebug(step, fullArgs, result),
        evidence,
      );
      const failure = new assert.AssertionError({ message });
      reportedFailures.add(failure);
      throw failure;
    }
    if (stepOptions.expectFailure === true && result.status === 0) {
      assert.fail(`${step} unexpectedly succeeded\ncommand: agent-device ${fullArgs.join(' ')}`);
    }
  }

  function captureFailedStepEvidence(context: Context): Promise<FailedStepEvidence> {
    const runCli = options.runCli ?? runBuiltCliJson;
    const deviceEvidence = options.deviceEvidence;
    return collectFailedStepEvidence({
      stem: path.join(context.artifactDir, `failed-step-${context.stepHistory.length}`),
      runCli: (args) => runCli(options.commonFlags(context, args), context.env),
      ...(deviceEvidence ? { deviceEvidence: () => deviceEvidence(context) } : {}),
      ...(options.deviceEvidenceTimeoutMs === undefined
        ? {}
        : { deviceEvidenceTimeoutMs: options.deviceEvidenceTimeoutMs }),
    });
  }

  function updateSessionState(context: Context, command: string | undefined, status: number): void {
    if (status !== 0) return;
    if (command === 'open') context.sessionOpen = true;
    if (command === 'close') context.sessionOpen = false;
  }

  function verifyCommand(context: Context, command: string, evidence: string): void {
    recordCommandEvidence(context, command, command, evidence);
  }

  function verifyNestedCommand(
    context: Context,
    command: string,
    executedCommand: string,
    evidence: string,
  ): void {
    recordCommandEvidence(context, command, executedCommand, evidence);
  }

  function recordCommandEvidence(
    context: Context,
    command: string,
    executedCommand: string,
    evidence: string,
  ): void {
    assert.ok(
      context.stepHistory.some(
        (record) =>
          record.scenario === context.currentScenario &&
          record.commandName === executedCommand &&
          record.accepted,
      ),
      `${context.currentScenario} credited ${command} without a successful ${executedCommand} execution`,
    );
    context.commandEvidence[command] = [...(context.commandEvidence[command] ?? []), evidence];
  }

  function verifyBehavior(context: Context, behavior: BehaviorId, evidence: string): void {
    context.behaviorEvidence[behavior] = [...(context.behaviorEvidence[behavior] ?? []), evidence];
  }

  async function sessionExists(context: Context): Promise<boolean> {
    const inventory = await runStep(
      context,
      'inspect final session ownership',
      ['session', 'list'],
      {
        commonFlags: false,
      },
    );
    const sessions = Array.isArray(inventory.json?.data?.sessions)
      ? inventory.json.data.sessions
      : [];
    return sessions.some((session: { name?: unknown }) => session.name === context.session);
  }

  return {
    recordFailure,
    runScenario,
    runStep,
    sessionExists,
    verifyBehavior,
    verifyCommand,
    verifyNestedCommand,
  };
}

export function requiredEnv(name: string, enabledFlag: string): string {
  const value = process.env[name]?.trim();
  assert.ok(value, `${name} is required when ${enabledFlag}=1`);
  return value;
}

function evidenceCounts<Key extends string>(
  keys: readonly Key[],
  evidence: Partial<Record<Key, string[]>>,
): ReadonlyMap<Key, number> {
  return new Map(keys.map((key) => [key, evidence[key]?.length ?? 0]));
}

function assertNewEvidence<Key extends string>(
  scenarioId: string,
  keys: readonly Key[],
  evidence: Partial<Record<Key, string[]>>,
  counts: ReadonlyMap<Key, number>,
): void {
  for (const key of keys) {
    assert.ok(
      (evidence[key]?.length ?? 0) > (counts.get(key) ?? 0),
      `${scenarioId} produced no specific evidence for ${key}`,
    );
  }
}

function withJson(args: readonly string[]): string[] {
  return args.includes('--json') ? [...args] : [...args, '--json'];
}

function writeStepHistory<BehaviorId extends string>(context: LiveDeviceContext<BehaviorId>): void {
  fs.writeFileSync(
    path.join(context.artifactDir, 'step-history.json'),
    JSON.stringify(context.stepHistory, null, 2),
  );
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
