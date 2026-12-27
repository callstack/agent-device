import { replayTestAttemptFailure } from './session-test-attempt-failure.ts';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  type ReplayTestAttemptFailed,
  type ReplayTestAttemptOutcome,
  type ReplayTestAttemptStepSink,
  type ReplayTestEmitDiagnostic,
  type ReplayTestPlatform,
  type ReplayTestRunReplayParams,
  type ReplayTestTarget,
  type ReplayTestRuntimeDependencies,
} from '@agent-device/contracts/replay-test-execution';

const NODE_MAX_TIMER_DELAY_MS = 2_147_483_647;
const REPLAY_TIMEOUT_CLEANUP_GRACE_MS = 2_000;
const REPLAY_TEST_TIMEOUT_HINT =
  'Replay test timeouts are cooperative; the active command may take a short grace period to stop.';

/** Why a `replay --test` attempt ends as an infrastructure failure on the timeout path. */
const REPLAY_TEST_TIMEOUT_REASONS = {
  // The cooperative deadline ended the attempt while the abandoned replay may still run.
  timeout: { reason: 'timeout' },
  // Cleanup of an abandoned replay is still pending, so the suite stops instead of retrying.
  cleanupPending: { reason: 'timeout_cleanup_pending' },
} as const satisfies ReasonTable<'replay'>;

export async function runReplayTestAttempt(
  params: {
    filePath: string;
    sessionName: string;
    requestId: string;
    parentRequestId?: string;
    timeoutMs?: number;
    platform?: ReplayTestPlatform;
    target?: ReplayTestTarget;
    artifactsDir?: string;
    shard?: ReplayTestRunReplayParams['shard'];
    onStep?: ReplayTestAttemptStepSink;
    // Only the capabilities this attempt actually exercises. It never publishes progress, so
    // it is not handed `emitProgress` — authority narrows across every hop (#1478 P3b).
  } & Pick<
    ReplayTestRuntimeDependencies,
    | 'runReplay'
    | 'cleanupSession'
    | 'finalizeAttempt'
    | 'emitDiagnostic'
    | 'bindAttemptCancellation'
  >,
): Promise<ReplayTestAttemptOutcome> {
  const {
    filePath,
    sessionName,
    requestId,
    parentRequestId,
    timeoutMs,
    platform,
    target,
    artifactsDir,
    shard,
    onStep,
    runReplay,
    cleanupSession,
    finalizeAttempt,
    emitDiagnostic,
    bindAttemptCancellation,
  } = params;
  const artifactPaths = new Set<string>();
  const cleanupArtifactPaths = new Set<string>();
  let clearAttemptTimer: (() => void) | undefined;
  let timedOut = false;
  let replaySettled = false;
  let outcome: ReplayTestAttemptOutcome | undefined;
  const attemptStartedAt = Date.now();
  const tracePath = prepareReplayTestTimingTrace({
    artifactsDir,
    artifactPaths,
    filePath,
    sessionName,
    requestId,
    timeoutMs,
    platform,
    target,
  });
  const appendTimingEvent = createAttemptTraceAppender(tracePath, emitDiagnostic);
  const timeout =
    timeoutMs === undefined
      ? undefined
      : { durationMs: timeoutMs, deadlineAtMs: Date.now() + timeoutMs };
  const cancellation = bindAttemptCancellation({
    attemptId: requestId,
    parentAttemptId: parentRequestId,
    deadlineAtMs: timeout?.deadlineAtMs,
  });
  async function replay(): Promise<ReplayTestAttemptOutcome> {
    return await runReplay({
      filePath,
      sessionName,
      platform,
      target,
      requestId,
      artifactsDir,
      artifactPaths,
      tracePath,
      appendTimingEvent,
      shard,
      onStep,
    });
  }
  const replayPromise = replay()
    .catch((error) => replayTestAttemptFailure({ error: normalizeError(error) }))
    .finally(() => {
      replaySettled = true;
      cancellation.release();
    });

  try {
    outcome = timeout
      ? await Promise.race([
          replayPromise,
          new Promise<ReplayTestAttemptOutcome>((resolve) => {
            clearAttemptTimer = scheduleAttemptDeadline(timeout.deadlineAtMs, () => {
              timedOut = true;
              cancellation.cancel();
              resolve(createReplayTestTimeoutOutcome(timeout.durationMs, [...artifactPaths]));
            });
          }),
        ])
      : await replayPromise;
    appendTimingEvent({
      type: 'replay_test_attempt_stop',
      ts: new Date().toISOString(),
      session: sessionName,
      ok: outcome.status === 'passed',
      timedOut,
      durationMs: Date.now() - attemptStartedAt,
      errorCode: outcome.status === 'passed' ? undefined : outcome.error.code,
    });
  } finally {
    clearAttemptTimer?.();
    if (timedOut) await waitForReplayAfterTimeout(replayPromise);
    const finalizeFailure = await finalizeReplayTestAttempt({
      finalizeAttempt,
      sessionName,
      artifactPaths,
      artifactsDir,
      tracePath,
      appendTimingEvent,
      emitDiagnostic,
    });
    if (outcome?.status === 'passed' && finalizeFailure) {
      outcome = appendReplayTestWarning(
        outcome,
        `Replay test finalization failed: ${finalizeFailure.error.message}`,
      );
    }
    if (!replaySettled) {
      outcome = markReplayTimeoutCleanupPending(outcome);
      emitDiagnostic({
        level: 'warn',
        phase: 'test_timeout_cleanup_race',
        data: {
          session: sessionName,
          requestId,
          graceMs: REPLAY_TIMEOUT_CLEANUP_GRACE_MS,
        },
      });
      void cleanupSessionAfterLateReplay({
        replayPromise,
        cleanupSession,
        sessionName,
        requestId,
        emitDiagnostic,
      });
    }
    const cleanupStartedAt = Date.now();
    try {
      appendTimingEvent({
        type: 'replay_test_cleanup_start',
        ts: new Date().toISOString(),
        session: sessionName,
      });
      const cleanupWarnings = await cleanupSession(sessionName, cleanupArtifactPaths);
      if (outcome && cleanupWarnings)
        for (const warning of cleanupWarnings) outcome = appendReplayTestWarning(outcome, warning);
      appendTimingEvent({
        type: 'replay_test_cleanup_stop',
        ts: new Date().toISOString(),
        session: sessionName,
        ok: true,
        durationMs: Date.now() - cleanupStartedAt,
      });
    } catch (error) {
      const appErr = normalizeError(error);
      appendTimingEvent({
        type: 'replay_test_cleanup_stop',
        ts: new Date().toISOString(),
        session: sessionName,
        ok: false,
        durationMs: Date.now() - cleanupStartedAt,
        errorCode: appErr.code,
      });
      emitDiagnostic({
        level: 'warn',
        phase: 'test_cleanup_failed',
        data: {
          session: sessionName,
          error: appErr.message,
        },
      });
      outcome = markReplayTestCleanupFailure(outcome, appErr, artifactPaths);
    }
  }
  for (const file of cleanupArtifactPaths) artifactPaths.add(file);
  return finishReplayTestAttempt(outcome, timedOut, artifactPaths, cleanupArtifactPaths);
}

function finishReplayTestAttempt(
  outcome: ReplayTestAttemptOutcome | undefined,
  timedOut: boolean,
  artifactPaths: Set<string>,
  cleanupArtifactPaths: Set<string>,
): ReplayTestAttemptOutcome {
  if (timedOut && outcome?.status === 'failed') {
    const paths = [...artifactPaths];
    return {
      ...outcome,
      artifactPaths: paths,
      error: {
        ...outcome.error,
        details: { ...outcome.error.details, artifactPaths: paths },
      },
    };
  }
  if (outcome && cleanupArtifactPaths.size > 0) {
    return {
      ...outcome,
      artifactPaths: [...new Set([...outcome.artifactPaths, ...cleanupArtifactPaths])],
    };
  }
  return (
    outcome ??
    replayTestAttemptFailure({
      error: { code: 'COMMAND_FAILED', message: 'Unknown replay test failure' },
    })
  );
}

function scheduleAttemptDeadline(deadlineAtMs: number, onDeadline: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function arm(): void {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      onDeadline();
      return;
    }
    timer = setTimeout(arm, Math.min(remainingMs, NODE_MAX_TIMER_DELAY_MS));
  }
  arm();
  return () => clearTimeout(timer);
}

/**
 * Cleanup is the ownership handoff between attempts. A failed cleanup leaves the prior attempt's
 * device/session state unknown, so the scheduler must stop instead of retrying into a live claim.
 * Keep an action failure as the user-facing cause when one already exists; the infrastructure tag
 * is the scheduler-only fact that prevents a contended follow-up attempt.
 */
function markReplayTestCleanupFailure(
  outcome: ReplayTestAttemptOutcome | undefined,
  cleanupError: ReturnType<typeof normalizeError>,
  artifactPaths: Set<string>,
): ReplayTestAttemptOutcome {
  if (outcome?.status === 'failed') {
    return { ...outcome, infrastructure: true };
  }
  return replayTestAttemptFailure({
    error: cleanupError,
    artifactPaths: [...artifactPaths],
    infrastructure: true,
  });
}

async function waitForReplayAfterTimeout(
  replayPromise: Promise<ReplayTestAttemptOutcome>,
): Promise<void> {
  await Promise.race([replayPromise, sleep(REPLAY_TIMEOUT_CLEANUP_GRACE_MS)]);
}

async function cleanupSessionAfterLateReplay(params: {
  replayPromise: Promise<ReplayTestAttemptOutcome>;
  cleanupSession: ReplayTestRuntimeDependencies['cleanupSession'];
  sessionName: string;
  requestId: string;
  emitDiagnostic: ReplayTestEmitDiagnostic;
}): Promise<void> {
  const { replayPromise, cleanupSession, sessionName, requestId, emitDiagnostic } = params;
  try {
    await replayPromise;
  } finally {
    try {
      const warnings = await cleanupSession(sessionName);
      for (const warning of warnings ?? [])
        emitDiagnostic({
          level: 'warn',
          phase: 'test_late_cleanup_warning',
          data: { session: sessionName, requestId, warning },
        });
    } catch (error) {
      const appErr = normalizeError(error);
      emitDiagnostic({
        level: 'warn',
        phase: 'test_late_cleanup_failed',
        data: {
          session: sessionName,
          requestId,
          error: appErr.message,
        },
      });
    }
  }
}

async function finalizeReplayTestAttempt(params: {
  finalizeAttempt: ReplayTestRuntimeDependencies['finalizeAttempt'];
  sessionName: string;
  artifactPaths: Set<string>;
  artifactsDir?: string;
  tracePath?: string;
  appendTimingEvent: ReplayTestRunReplayParams['appendTimingEvent'];
  emitDiagnostic: ReplayTestEmitDiagnostic;
}): Promise<ReplayTestAttemptFailed | undefined> {
  const {
    finalizeAttempt,
    sessionName,
    artifactPaths,
    artifactsDir,
    tracePath,
    appendTimingEvent,
    emitDiagnostic,
  } = params;
  if (!finalizeAttempt) return undefined;
  const finalizeStartedAt = Date.now();
  appendTimingEvent({
    type: 'replay_test_finalize_start',
    ts: new Date().toISOString(),
    session: sessionName,
  });
  try {
    const finalized = await finalizeAttempt({
      sessionName,
      artifactPaths,
      artifactsDir,
      tracePath,
      appendTimingEvent,
    });
    appendTimingEvent({
      type: 'replay_test_finalize_stop',
      ts: new Date().toISOString(),
      session: sessionName,
      ok: finalized === undefined,
      durationMs: Date.now() - finalizeStartedAt,
      errorCode: finalized?.error.code,
    });
    return finalized;
  } catch (error) {
    const appErr = normalizeError(error);
    appendTimingEvent({
      type: 'replay_test_finalize_stop',
      ts: new Date().toISOString(),
      session: sessionName,
      ok: false,
      durationMs: Date.now() - finalizeStartedAt,
      errorCode: appErr.code,
    });
    emitDiagnostic({
      level: 'warn',
      phase: 'test_finalize_failed',
      data: {
        session: sessionName,
        error: appErr.message,
      },
    });
    return replayTestAttemptFailure({ error: appErr });
  }
}

function markReplayTimeoutCleanupPending(
  outcome: ReplayTestAttemptOutcome | undefined,
): ReplayTestAttemptOutcome | undefined {
  if (!outcome || outcome.status === 'passed') return outcome;
  return {
    ...outcome,
    // The abandoned replay is still running against the device, so the attempt is an
    // environmental failure rather than a test failure: the suite must stop rather than retry.
    infrastructure: true,
    error: {
      ...outcome.error,
      details: {
        ...(outcome.error.details ?? {}),
        reason: REPLAY_TEST_TIMEOUT_REASONS.cleanupPending.reason,
        timeoutCleanupPending: true,
      },
    },
  };
}

function appendReplayTestWarning(
  outcome: ReplayTestAttemptOutcome,
  warning: string,
): ReplayTestAttemptOutcome {
  return { ...outcome, warnings: [...outcome.warnings, warning] };
}

function prepareReplayTestTimingTrace(params: {
  artifactsDir?: string;
  artifactPaths: Set<string>;
  filePath: string;
  sessionName: string;
  requestId: string;
  timeoutMs?: number;
  platform?: ReplayTestPlatform;
  target?: ReplayTestTarget;
}): string | undefined {
  const {
    artifactsDir,
    artifactPaths,
    filePath,
    sessionName,
    requestId,
    timeoutMs,
    platform,
    target,
  } = params;
  if (!artifactsDir) return undefined;
  const tracePath = path.join(artifactsDir, 'replay-timing.ndjson');
  fs.mkdirSync(path.dirname(tracePath), { recursive: true });
  fs.writeFileSync(tracePath, '');
  artifactPaths.add(tracePath);
  appendReplayTestTimingEvent(tracePath, {
    type: 'replay_test_attempt_start',
    ts: new Date().toISOString(),
    replayPath: filePath,
    session: sessionName,
    requestId,
    timeoutMs,
    platform,
    target,
  });
  return tracePath;
}

function appendReplayTestTimingEvent(
  tracePath: string | undefined,
  event: Record<string, unknown>,
): void {
  if (!tracePath) return;
  fs.appendFileSync(tracePath, `${JSON.stringify(event)}\n`);
}

function createReplayTestTimeoutOutcome(
  timeoutMs: number,
  artifactPaths: string[] = [],
): ReplayTestAttemptOutcome {
  return replayTestAttemptFailure({
    artifactPaths,
    error: {
      code: 'COMMAND_FAILED',
      message: `TIMEOUT after ${timeoutMs}ms`,
      hint: REPLAY_TEST_TIMEOUT_HINT,
      details: {
        reason: REPLAY_TEST_TIMEOUT_REASONS.timeout.reason,
        timeoutMs,
        timeoutMode: 'cooperative',
        artifactPaths,
      },
    },
  });
}

function createAttemptTraceAppender(
  tracePath: string | undefined,
  emitDiagnostic: ReplayTestEmitDiagnostic,
): ReplayTestRunReplayParams['appendTimingEvent'] {
  let writablePath = tracePath;
  return (event) => {
    if (!writablePath) return;
    try {
      appendReplayTestTimingEvent(writablePath, event);
    } catch (error) {
      writablePath = undefined;
      emitDiagnostic({
        level: 'warn',
        phase: 'test_timing_trace_failed',
        data: { tracePath, error: normalizeError(error).message },
      });
    }
  };
}
