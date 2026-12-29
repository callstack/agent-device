import {
  AppError,
  asAppError,
  createRequestCanceledError,
  discloseDispatch,
  discloseUnclassifiedDispatch,
  isRequestCanceledError,
  type DispatchDisclosure,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { ReadinessPhase } from '@agent-device/contracts/wait';
import { emitDiagnostic, getRequestDeadlineMs } from './host.ts';
import {
  isPhysicalAppleRunnerDevice,
  resolveDefaultRunnerStartupTimeoutMs,
} from './runner-startup-transport.ts';
import { RUNNER_COMMAND_TIMEOUT_MS } from './runner-transport.ts';
import {
  type RunnerSession,
  assertExpectedRunnerSession,
  ensureRunnerSession,
  invalidateRunnerSession,
  executeRunnerCommandWithSession,
  markRunnerSessionServed,
  readRunnerSessionLiveness,
} from './runner-session.ts';
import { normalizeRunnerStartupTimeoutMs } from './runner-session-types.ts';
import {
  assertRunnerRequestActive,
  callerDeadlineExpired,
  resolveRunnerRequestSignal,
  withRunnerCommandId,
  type RunnerCommand,
} from './runner-contract.ts';
import {
  RUNNER_STARTUP_FAILURE_REASONS,
  isRetryableRunnerError,
  shouldRetainRunnerSession,
  isRunnerPreSendRefusal,
  isStructuredRunnerFailure,
  resolveFirstAttemptDispatch,
  shouldRebuildCachedRunnerArtifact,
  shouldRestartRunnerAfterReadinessPreflight,
  shouldRestartRunnerBeforeCommandSend,
  shouldRetryRunnerConnectError,
} from './runner-error-classification.ts';
import type {
  AppleRunnerCommandOptions,
  AppleRunnerPrepareOptions,
  AppleRunnerPrepareResult,
} from './runner-provider.ts';
import {
  assertRunnerStartAdmitsPreparation,
  finishRunnerStartAdmission,
  markRunnerXctestrunArtifactBadForRun,
  openRunnerStartLoopAdmission,
} from './runner-xctestrun.ts';
import { handleRunnerTransportErrorAfterCommandSend } from './runner-command-recovery.ts';
import {
  buildRunnerRecycleBudgetExhaustedError,
  commitRunnerRecycle,
  hasRunnerRequestTouchedSession,
  markRunnerRequestTouchedSession,
  readRunnerStartupFailure,
  recordRunnerStartupFailure,
  runnerRecycleLedgerKey,
  tryBeginRunnerRecycle,
} from './runner-recycle-ledger.ts';

const RUNNER_PREPARE_REASONS = {
  // `prepare ios-runner` ran out of its deadline before the named `details.phase` began.
  deadlineExpired: { reason: 'prepare_deadline_expired' },
  // The cached runner failed its health check, and the rebuilt runner failed it too;
  // `details.rebuiltFailureMessage` says how.
  rebuiltRunnerUnhealthy: { reason: 'prepare_rebuilt_runner_unhealthy' },
} as const satisfies ReasonTable<'prepare'>;

export type PrepareIosRunnerOptions = AppleRunnerPrepareOptions;
export type PrepareIosRunnerResult = AppleRunnerPrepareResult;

const PREPARE_RUNNER_HEALTH_MAX_SESSION_ATTEMPTS = 2;

type PrepareDeadlinePhaseTimeouts = Partial<
  Pick<PrepareIosRunnerOptions, 'buildTimeoutMs' | 'startupTimeoutMs'>
>;

export async function prepareLocalIosRunner(
  device: DeviceInfo,
  options: PrepareIosRunnerOptions,
): Promise<PrepareIosRunnerResult> {
  assertRunnerRequestActive(options.requestId);
  const signal = resolveRunnerRequestSignal(options);
  const command = withRunnerCommandId({ command: 'uptime' });
  // One admission for the whole attempt loop, supplied to every start it makes: a teardown that
  // lands mid-loop closes it, and the health retry that would re-enter the start and rebuild the
  // runner the loop's killed child was building meets a closed gate instead (#3220).
  const startAdmission = openRunnerStartLoopAdmission(device.id);
  let recoveryReason: string | undefined;
  let suspect: SuspectCachedArtifact | undefined;
  try {
    for (let attempt = 1; attempt <= PREPARE_RUNNER_HEALTH_MAX_SESSION_ATTEMPTS; attempt += 1) {
      const result = await runPrepareAttempt({
        device,
        command,
        options: { ...options, startAdmission },
        signal,
        attempt,
        recoveryReason,
        suspect,
      });
      if (result.kind === 'prepared') return result.result;
      recoveryReason = result.recoveryReason;
      suspect = result.suspect;
    }
  } finally {
    finishRunnerStartAdmission(startAdmission);
  }

  // Unreachable while PREPARE_RUNNER_HEALTH_MAX_SESSION_ATTEMPTS is positive.
  throw new AppError('COMMAND_FAILED', 'iOS runner prepare failed');
}

type RestoredRunnerSession = RunnerSession & {
  xctestrunArtifact: NonNullable<RunnerSession['xctestrunArtifact']>;
};

/** A restored artifact that a failed attempt indicted, and the failure that indicted it. */
type SuspectCachedArtifact = Readonly<{
  artifact: RestoredRunnerSession['xctestrunArtifact'];
  reason: string;
}>;

type PrepareAttemptResult =
  | { kind: 'prepared'; result: PrepareIosRunnerResult }
  | { kind: 'retry'; recoveryReason: string; suspect: SuspectCachedArtifact | undefined };

async function runPrepareAttempt(params: {
  device: DeviceInfo;
  command: RunnerCommand;
  options: PrepareIosRunnerOptions;
  signal: AbortSignal | undefined;
  attempt: number;
  recoveryReason: string | undefined;
  suspect: SuspectCachedArtifact | undefined;
}): Promise<PrepareAttemptResult> {
  const { device, command, options, signal, attempt, recoveryReason, suspect } = params;
  const connectStartedAt = Date.now();
  assertRunnerStartAdmitsPreparation(device.id, options.startAdmission);
  const prior = readRunnerStartupFailure(runnerRecycleLedgerKey(options, command), device.id);
  if (prior?.blocksNewStart && readRunnerSessionLiveness(device.id)?.liveness !== 'ready') {
    throw prior.error;
  }
  let sessionPhaseTimeouts: PrepareDeadlinePhaseTimeouts;
  try {
    sessionPhaseTimeouts = readPrepareDeadlinePhaseTimeouts(options, 'runner_session');
  } catch (error) {
    // The indicted attempt spent the deadline, so no rebuild fits in this prepare. Cleaning the
    // artifact makes the next prepare build a fresh one.
    if (suspect) await markRunnerXctestrunArtifactBadForRun(suspect.artifact, suspect.reason);
    throw error;
  }
  const session = await ensureRunnerSession(device, {
    ...options,
    cleanStaleBundles: attempt > 1 ? true : options.cleanStaleBundles,
    ...sessionPhaseTimeouts,
  });
  assertExpectedRunnerSession(session, options.expectedRunnerSessionId);
  const connectMs = Date.now() - connectStartedAt;
  try {
    const result = await runPrepareHealthCheck(
      device,
      session,
      command,
      options,
      signal,
      connectMs,
      {
        recoveryReason,
      },
    );
    return { kind: 'prepared', result: recordPrepareResult(device, result) };
  } catch (error) {
    return await handlePrepareHealthFailure({
      device,
      session,
      command,
      options,
      signal,
      attempt,
      error,
      suspect,
    });
  }
}

async function handlePrepareHealthFailure(params: {
  device: DeviceInfo;
  session: RunnerSession;
  command: RunnerCommand;
  options: PrepareIosRunnerOptions;
  signal: AbortSignal | undefined;
  attempt: number;
  error: unknown;
  suspect: SuspectCachedArtifact | undefined;
}): Promise<PrepareAttemptResult> {
  const { device, session, command, options, signal, attempt, error } = params;
  assertRunnerStartAdmitsPreparation(device.id, options.startAdmission);
  if (options.expectedRunnerSessionId !== undefined) throw error;
  const appErr = asAppError(error, 'COMMAND_FAILED');
  if (isRequestCanceledError(appErr)) {
    await invalidateRunnerSessionBestEffort(session, 'prepare_runner_request_canceled');
    throw error;
  }
  if (shouldRetainRunnerSession(appErr)) throw error;
  // A slow boot on a loaded host fails the same way as a corrupt artifact, and the rebuild cleans
  // a cache that concurrent sessions read. The first indictment retries on the cache; a retry that
  // also fails, in any way, rebuilds it (#4689).
  if (params.suspect && hasRestoredRunnerArtifact(session)) {
    return {
      kind: 'prepared',
      result: await recoverBadCachedRunnerArtifact({
        device,
        session,
        command,
        options,
        signal,
        reason: params.suspect.reason,
      }),
    };
  }
  if (
    options.prepareDeadline === undefined &&
    isExhaustedPhysicalStartupFailure(device, session, appErr)
  ) {
    return await failExhaustedPhysicalStart(params, appErr, 'prepare_runner_health_failed');
  }
  if (!shouldRetryPrepareRunnerHealthFailure(appErr)) {
    throw error;
  }
  const reason = appErr.message || 'runner_health_failed';
  if (attempt >= PREPARE_RUNNER_HEALTH_MAX_SESSION_ATTEMPTS) {
    await invalidateRunnerSessionBestEffort(session, 'prepare_runner_health_failed');
    throw error;
  }

  assertRunnerRequestActive(options.requestId);
  await invalidateRunnerSession(session, 'prepare_runner_health_retry');
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_runner_prepare_health_retry',
    data: {
      command: command.command,
      commandId: command.commandId,
      sessionId: session.sessionId,
      attempt,
      maxAttempts: PREPARE_RUNNER_HEALTH_MAX_SESSION_ATTEMPTS,
      reason,
    },
  });
  return {
    kind: 'retry',
    recoveryReason: reason,
    suspect: shouldRecoverBadCachedRunnerArtifact(appErr, session)
      ? { artifact: session.xctestrunArtifact, reason }
      : undefined,
  };
}

async function recoverBadCachedRunnerArtifact(params: {
  device: DeviceInfo;
  session: RestoredRunnerSession;
  command: RunnerCommand;
  options: PrepareIosRunnerOptions;
  signal: AbortSignal | undefined;
  reason: string;
}): Promise<PrepareIosRunnerResult> {
  const { device, session, command, options, signal, reason } = params;
  await invalidateRunnerSession(session, 'prepare_cached_runner_health_failed');
  await markRunnerXctestrunArtifactBadForRun(session.xctestrunArtifact, reason);
  const connectStartedAt = Date.now();
  const rebuiltSession = await ensureRunnerSession(device, {
    ...options,
    cleanStaleBundles: true,
    forceRunnerXctestrunRebuild: true,
    ...readPrepareDeadlinePhaseTimeouts(options, 'runner_rebuild'),
  });
  const connectMs = Date.now() - connectStartedAt;
  try {
    const recovered = await runPrepareHealthCheck(
      device,
      rebuiltSession,
      command,
      options,
      signal,
      connectMs,
      { recoveryReason: reason },
    );
    emitDiagnostic({
      level: 'info',
      phase: 'ios_runner_prepare_bad_cache_recovered',
      data: {
        command: command.command,
        commandId: command.commandId,
        sessionId: rebuiltSession.sessionId,
        xctestrunPath: rebuiltSession.xctestrunArtifact?.xctestrunPath,
        reason,
      },
    });
    return recordPrepareResult(device, recovered);
  } catch (error) {
    await invalidateRunnerSessionBestEffort(rebuiltSession, 'prepare_rebuilt_runner_health_failed');
    const wrapped = wrapPrepareHealthFailure(error, rebuiltSession, reason);
    emitPrepareDiagnostic(device, {
      cache: rebuiltSession.xctestrunArtifact?.cache,
      artifact: rebuiltSession.xctestrunArtifact?.artifact,
      buildMs: rebuiltSession.xctestrunArtifact?.buildMs,
      connectMs,
      healthCheckMs: 0,
      xctestrunPath: rebuiltSession.xctestrunArtifact?.xctestrunPath,
      failureReason: wrapped.message,
    });
    throw wrapped;
  }
}

async function invalidateRunnerSessionBestEffort(
  session: RunnerSession,
  reason: Parameters<typeof invalidateRunnerSession>[1],
): Promise<void> {
  try {
    await invalidateRunnerSession(session, reason);
  } catch {}
}

function isExhaustedPhysicalStartupFailure(
  device: DeviceInfo,
  session: RunnerSession,
  error: AppError,
): boolean {
  if (!isPhysicalAppleRunnerDevice(device)) return false;
  if (session.state === 'ready') return false;
  if (error.details?.reason === RUNNER_STARTUP_FAILURE_REASONS.listenerPortInUse.reason) {
    return false;
  }
  const connectReason = error.details?.runnerConnectFailureReason;
  return (
    connectReason === 'runner_connect_refused' ||
    connectReason === 'xcodebuild_exited_early' ||
    connectReason === 'runner_endpoint_probe_exhausted' ||
    error.details?.runnerReadinessPreflightFailed === true
  );
}

async function failExhaustedPhysicalStart(
  params: Pick<RunnerRestart, 'device' | 'command' | 'options' | 'session'>,
  error: AppError,
  reason: Parameters<typeof invalidateRunnerSession>[1],
): Promise<never> {
  const { device, command, options, session } = params;
  recordRunnerStartupFailure(runnerRecycleLedgerKey(options, command), device.id, {
    error,
    blocksNewStart: true,
  });
  await invalidateRunnerSessionBestEffort(session, reason);
  // The request's own deadline also cancels it, and must not hide the first error.
  if ((remainingRequestMs(getRequestDeadlineMs(options.requestId)) ?? 1) > 0) {
    assertRunnerRequestActive(options.requestId);
  }
  throw error;
}

function shouldRetryPrepareRunnerHealthFailure(error: AppError): boolean {
  if (isRequestCanceledError(error)) return false;
  return (
    isRetryableRunnerError(error) ||
    shouldRetryRunnerConnectError(error) ||
    shouldRestartRunnerBeforeCommandSend(error, { command: 'uptime' })
  );
}

/**
 * Runs one runner command and discloses `dispatched: no` on a failure raised before the command
 * reached the exchange, or classified as a pre-send refusal by the recovery table.
 */
export async function executeRunnerCommand(
  device: DeviceInfo,
  command: RunnerCommand,
  options: AppleRunnerCommandOptions,
): Promise<Record<string, unknown>> {
  const exchange = { entered: false };
  try {
    return await executeRunnerCommandAttempt(device, command, options, exchange);
  } catch (error) {
    const failure = asAppError(error);
    if (!exchange.entered) throw discloseUnclassifiedDispatch(failure, 'no');
    if (isRunnerPreSendRefusal(failure)) throw discloseUnclassifiedDispatch(failure, 'no');
    throw failure;
  }
}

// fallow-ignore-next-line complexity
async function executeRunnerCommandAttempt(
  device: DeviceInfo,
  command: RunnerCommand,
  options: AppleRunnerCommandOptions,
  exchange: { entered: boolean },
): Promise<Record<string, unknown>> {
  assertRunnerRequestActive(options.requestId);
  const signal = resolveRunnerRequestSignal(options);
  const recycleKey = runnerRecycleLedgerKey(options, command);
  let session: RunnerSession | undefined;
  let recycleBootBegun = false;
  const livenessAtEntry = readRunnerSessionLiveness(device.id)?.liveness ?? 'gone';
  try {
    const prior = readRunnerStartupFailure(recycleKey, device.id);
    if (prior?.blocksNewStart && (livenessAtEntry === 'gone' || livenessAtEntry === 'stopped')) {
      throw prior.error;
    }
    // A request that already used a runner session and finds no runner process is about to pay
    // for a recycle boot (~25s): bound that to the per-request recycle budget so a hostile screen
    // fails fast with a preserved session instead of stacking runner boots (#1105).
    // `gone` and `stopped` are the two liveness answers that mean no runner is answering now, so
    // this command is the one that would start a process (#2662).
    if (
      (livenessAtEntry === 'gone' || livenessAtEntry === 'stopped') &&
      hasRunnerRequestTouchedSession(recycleKey)
    ) {
      if (!tryBeginRunnerRecycle(recycleKey)) {
        throw buildRunnerRecycleBudgetExhaustedError(command, options);
      }
      recycleBootBegun = true;
    }
    session = await ensureRunnerSession(device, options);
    assertExpectedRunnerSession(session, options.expectedRunnerSessionId);
    markRunnerSessionServed(session, command);
    if (recycleBootBegun) {
      commitRunnerRecycle(recycleKey);
    }
    markRunnerRequestTouchedSession(recycleKey);
    const timeoutMs = await readRunnerCommandTimeoutMs(session);
    exchange.entered = true;
    return await executeRunnerCommandWithSession(
      device,
      session,
      command,
      options.logPath,
      timeoutMs,
      signal,
      options.expectedRunnerSessionId === undefined ? undefined : options.foregroundProbe,
    );
  } catch (error) {
    if (options.expectedRunnerSessionId !== undefined) throw error;
    const appErr = asAppError(error, 'COMMAND_FAILED');
    const runnerNeverAnswered = session
      ? session.state === 'starting'
      : livenessAtEntry !== 'ready';
    if (runnerNeverAnswered && isRequestCanceledError(appErr)) {
      // A cancelled request leaves no half-started runner behind. A caller whose own deadline ran
      // out mid-start leaves it running: the session's launch budget bounds it, the next request
      // joins it instead of paying it again, and the reuse check retires it once that budget is
      // spent (#2894).
      if (session && !callerDeadlineExpired(options)) {
        await invalidateRunnerSessionBestEffort(session, 'runner_startup_request_canceled');
      }
      throw createRequestCanceledError(
        { ...appErr.details, readinessPhase: 'runner-start' satisfies ReadinessPhase },
        appErr,
      );
    }
    return await handleRunnerCommandFailure(
      { device, command, options, signal },
      session,
      error,
      'first',
      appErr,
    );
  }
}

type RunnerCommandContext = {
  device: DeviceInfo;
  command: RunnerCommand;
  options: AppleRunnerCommandOptions;
  signal: AbortSignal | undefined;
};

async function handleRunnerCommandFailure(
  context: RunnerCommandContext,
  session: RunnerSession | undefined,
  error: unknown,
  attempt: 'first' | 'restart',
  appErr = asAppError(error, 'COMMAND_FAILED'),
): Promise<Record<string, unknown>> {
  if (
    shouldRetainRunnerSession(appErr) &&
    appErr.details?.runnerReadinessPreflightFailed === true
  ) {
    throw discloseDispatch(appErr, 'no');
  }
  if (!session) throw error;
  if (attempt === 'first') {
    if (isExhaustedPhysicalStartupFailure(context.device, session, appErr)) {
      return await failExhaustedPhysicalStart(
        { ...context, session },
        appErr,
        'runner_connect_failed_before_command_send',
      );
    }
    const connect = shouldRestartRunnerBeforeCommandSend(appErr, context.command);
    if (connect || shouldRestartRunnerAfterReadinessPreflight(appErr)) {
      return await restartSessionAndRunCommand({
        ...context,
        session,
        firstError: appErr,
        ...(connect
          ? {
              restartReason: 'runner_connect_failed_before_command_send',
              firstAttemptDispatched: resolveFirstAttemptDispatch(appErr),
            }
          : {
              restartReason: 'runner_readiness_preflight_failed_before_command_send',
              firstAttemptDispatched: 'no',
            }),
      });
    }
  }
  // A structured reply (including RUNNER_BUSY) already answered the command.
  if (!isRetryableRunnerError(appErr) || isStructuredRunnerFailure(appErr)) throw error;
  return await handleRunnerTransportErrorAfterCommandSend({
    ...context,
    session,
    transportError: appErr,
    invalidationReason:
      attempt === 'first'
        ? 'transport_error_after_command_send'
        : 'transport_error_after_retry_command_send',
    invalidateSession: invalidateRunnerSession,
  });
}

type RunnerRestart = RunnerCommandContext & {
  session: RunnerSession;
  firstError: AppError;
  restartReason:
    | 'runner_connect_failed_before_command_send'
    | 'runner_readiness_preflight_failed_before_command_send';
  /**
   * What the failed first attempt disclosed about writing the command. After `unknown`, the replay
   * can double-send, and no failure of this restart may claim `no`.
   */
  firstAttemptDispatched: DispatchDisclosure;
};

async function restartSessionAndRunCommand(
  params: RunnerRestart,
): Promise<Record<string, unknown>> {
  const { device, command, options, signal, restartReason } = params;
  // At most one recycle per request: when the budget is spent, fail fast and KEEP the current
  // session — if the runner is merely busy draining abandoned work it answers the next request
  // cheaply, and a dead process is detected and cleaned by the next ensureRunnerSession (#1105).
  const recycleKey = runnerRecycleLedgerKey(options, command);
  const requestDeadlineMs = getRequestDeadlineMs(options.requestId);
  throwIfRestartDeadlineExhausted(recycleKey, params, requestDeadlineMs);
  assertRunnerRequestActive(options.requestId);
  if (!tryBeginRunnerRecycle(recycleKey)) {
    throw discloseDispatch(
      buildRunnerRecycleBudgetExhaustedError(command, options),
      params.firstAttemptDispatched,
    );
  }
  await invalidateRunnerSession(params.session, restartReason);
  throwIfRestartDeadlineExhausted(recycleKey, params, requestDeadlineMs);
  const restartStartupTimeoutMs = resolveRestartStartupTimeoutMs(
    options.startupTimeoutMs,
    remainingRequestMs(requestDeadlineMs),
  );
  const restartedSession = await ensureRunnerSession(device, {
    ...options,
    cleanStaleBundles: true,
    ...(restartStartupTimeoutMs !== undefined ? { startupTimeoutMs: restartStartupTimeoutMs } : {}),
  }).catch((error: unknown) => {
    throwIfRestartDeadlineExhausted(recycleKey, params, requestDeadlineMs);
    throw markRunnerRestartError(error, params);
  });
  commitRunnerRecycle(recycleKey);
  throwIfRestartDeadlineExhausted(recycleKey, params, requestDeadlineMs, restartedSession);
  const restartTimeoutMs = await readRunnerCommandTimeoutMs(restartedSession);
  try {
    const recovered = await executeRunnerCommandWithSession(
      device,
      restartedSession,
      command,
      options.logPath,
      restartTimeoutMs,
      signal,
    );
    if (restartReason === 'runner_readiness_preflight_failed_before_command_send') {
      emitDiagnostic({
        level: 'debug',
        phase: 'ios_runner_readiness_preflight_recovered',
        data: {
          command: command.command,
          commandId: command.commandId,
          recovery: 'session_restarted',
          sessionId: restartedSession.sessionId,
        },
      });
    }
    return recovered;
  } catch (error) {
    if (restartedSession.state === 'starting') {
      throwIfRestartDeadlineExhausted(recycleKey, params, requestDeadlineMs, restartedSession);
    }
    return await handleRunnerCommandFailure(
      { device, command, options, signal },
      restartedSession,
      error,
      'restart',
    ).catch((error: unknown) => {
      throw markRunnerRestartError(error, params, restartedSession);
    });
  }
}

async function readRunnerCommandTimeoutMs(session: RunnerSession): Promise<number> {
  if (session.state === 'ready') return RUNNER_COMMAND_TIMEOUT_MS;
  const { readRunnerStartupTimeoutMs } = await import('./runner-exchange.ts');
  return readRunnerStartupTimeoutMs(session);
}

function remainingRequestMs(requestDeadlineMs: number | undefined): number | undefined {
  return requestDeadlineMs === undefined ? undefined : Math.floor(requestDeadlineMs - Date.now());
}

function resolveRestartStartupTimeoutMs(
  explicitStartupTimeoutMs: number | undefined,
  remainingMs: number | undefined,
): number | undefined {
  const explicitMs = normalizeRunnerStartupTimeoutMs(explicitStartupTimeoutMs);
  if (remainingMs === undefined) return explicitMs;
  return explicitMs === undefined ? remainingMs : Math.min(explicitMs, remainingMs);
}

function throwIfRestartDeadlineExhausted(
  recycleKey: ReturnType<typeof runnerRecycleLedgerKey>,
  params: RunnerRestart,
  requestDeadlineMs: number | undefined,
  restartedSession?: RunnerSession,
): void {
  const remainingMs = remainingRequestMs(requestDeadlineMs);
  const requestExpired = remainingMs !== undefined && remainingMs <= 0;
  const launchExpired =
    restartedSession !== undefined &&
    restartedSession.state !== 'ready' &&
    restartedSession.launchDeadline?.isExpired() === true;
  if (!requestExpired && !launchExpired) return;
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_runner_restart_deadline_exhausted',
    data: {
      command: params.command.command,
      commandId: params.command.commandId,
      requestId: params.options.requestId,
      restartReason: params.restartReason,
      remainingMs,
    },
  });
  const failure = discloseDispatch(params.firstError, params.firstAttemptDispatched);
  recordRunnerStartupFailure(recycleKey, params.device.id, {
    error: failure,
    blocksNewStart: false,
  });
  throw failure;
}

function markRunnerRestartError(
  error: unknown,
  params: RunnerRestart,
  restartedSession?: RunnerSession,
): unknown {
  if (!(error instanceof AppError)) return error;
  const marked = new AppError(
    error.code,
    error.message,
    {
      ...(error.details ?? {}),
      runnerRestarted: true,
      runnerRestartReason: params.restartReason,
      runnerRestartCommand: params.command.command,
      ...(params.command.commandId ? { runnerRestartCommandId: params.command.commandId } : {}),
      runnerInvalidatedSessionId: params.session.sessionId,
      ...(restartedSession ? { runnerRestartSessionId: restartedSession.sessionId } : {}),
      ...(error.details?.logPath === undefined && params.options.logPath
        ? { logPath: params.options.logPath }
        : {}),
    },
    error.cause ?? error,
  );
  return discloseRestartDispatch(marked, params.firstAttemptDispatched, restartedSession);
}

/**
 * A restart that never replayed says what the first attempt did; a replay after a first attempt
 * that may have written the command cannot claim `no` for the two sends together. After an unwritten
 * first attempt the replay's own verdict stands; without one, only a pre-send refusal is `no`.
 */
function discloseRestartDispatch(
  error: AppError,
  firstAttemptDispatched: DispatchDisclosure,
  restartedSession: RunnerSession | undefined,
): AppError {
  if (!restartedSession || firstAttemptDispatched === 'unknown') {
    return discloseDispatch(error, firstAttemptDispatched);
  }
  return discloseUnclassifiedDispatch(error, isRunnerPreSendRefusal(error) ? 'no' : 'unknown');
}

async function runPrepareHealthCheck(
  device: DeviceInfo,
  session: RunnerSession,
  command: RunnerCommand,
  options: PrepareIosRunnerOptions,
  signal: AbortSignal | undefined,
  connectMs: number,
  reason?: { recoveryReason?: string; failureReason?: string },
): Promise<PrepareIosRunnerResult> {
  const healthStartedAt = Date.now();
  const timeoutMs = readPreparePhaseTimeoutMs(
    options.prepareDeadline,
    options.healthTimeoutMs,
    'runner_health',
    device,
    session,
  );
  const runner = await executeRunnerCommandWithSession(
    device,
    session,
    command,
    options.logPath,
    timeoutMs,
    signal,
  );
  return buildPrepareIosRunnerResult(
    runner,
    session,
    connectMs,
    Date.now() - healthStartedAt,
    reason,
  );
}

function readPrepareDeadlinePhaseTimeouts(
  options: PrepareIosRunnerOptions,
  phase: string,
): PrepareDeadlinePhaseTimeouts {
  if (!options.prepareDeadline) return {};
  const timeoutMs = readPreparePhaseTimeoutMs(
    options.prepareDeadline,
    options.buildTimeoutMs,
    phase,
  );
  return { buildTimeoutMs: timeoutMs, startupTimeoutMs: timeoutMs };
}

function readPreparePhaseTimeoutMs(
  deadline: PrepareIosRunnerOptions['prepareDeadline'],
  fallbackTimeoutMs: number | undefined,
  phase: string,
  device?: DeviceInfo,
  session?: Pick<RunnerSession, 'state'>,
): number {
  if (!deadline) {
    return (
      fallbackTimeoutMs ??
      (session?.state === 'starting'
        ? resolveDefaultRunnerStartupTimeoutMs(device)
        : RUNNER_COMMAND_TIMEOUT_MS)
    );
  }
  const remainingMs = Math.floor(deadline.remainingMs());
  if (remainingMs <= 0) {
    throw new AppError('COMMAND_FAILED', 'prepare ios-runner timed out', {
      phase,
      reason: RUNNER_PREPARE_REASONS.deadlineExpired.reason,
    });
  }
  return remainingMs;
}

/**
 * A rebuild here is a clean `xcodebuild`, so the verdict comes from the rules that indict
 * the artifact itself rather than from "anything the connect loop would tolerate".
 * Whether the session even carries a cached artifact is this module's fact, not the table's.
 */
function shouldRecoverBadCachedRunnerArtifact(
  error: AppError,
  session: RunnerSession,
): session is RestoredRunnerSession {
  return hasRestoredRunnerArtifact(session) && shouldRebuildCachedRunnerArtifact(error);
}

/** A freshly built artifact is never rebuilt: the build that just made it would not differ. */
function hasRestoredRunnerArtifact(session: RunnerSession): session is RestoredRunnerSession {
  const artifact = session.xctestrunArtifact;
  if (!artifact) return false;
  return artifact.cache !== 'miss';
}

function wrapPrepareHealthFailure(
  error: unknown,
  session: RunnerSession,
  restoredFailureReason: string,
): AppError {
  const appErr = asAppError(error, 'COMMAND_FAILED');
  return new AppError(
    appErr.code,
    'artifact restored but runner did not connect',
    {
      ...(appErr.details ?? {}),
      restoredFailureReason,
      xctestrunPath: session.xctestrunArtifact?.xctestrunPath,
      artifact: session.xctestrunArtifact?.artifact,
      cache: session.xctestrunArtifact?.cache,
      reason: RUNNER_PREPARE_REASONS.rebuiltRunnerUnhealthy.reason,
      rebuiltFailureMessage: appErr.message,
      ...(typeof appErr.details?.reason === 'string'
        ? { rebuiltFailureReason: appErr.details.reason }
        : {}),
    },
    appErr,
  );
}

function buildPrepareIosRunnerResult(
  runner: Record<string, unknown>,
  session: RunnerSession,
  connectMs: number,
  healthCheckMs: number,
  reason: { recoveryReason?: string; failureReason?: string } | undefined,
): PrepareIosRunnerResult {
  const artifact = session.xctestrunArtifact;
  const reasonFields = {
    ...(reason?.recoveryReason ? { recoveryReason: reason.recoveryReason } : {}),
    ...(reason?.failureReason ? { failureReason: reason.failureReason } : {}),
  };
  if (!artifact) {
    return {
      runner,
      connectMs: Math.max(0, connectMs),
      healthCheckMs: Math.max(0, healthCheckMs),
      ...reasonFields,
    };
  }
  return {
    runner,
    cache: artifact.cache,
    artifact: artifact.artifact,
    buildMs: artifact.buildMs,
    connectMs: Math.max(0, connectMs),
    healthCheckMs: Math.max(0, healthCheckMs),
    xctestrunPath: artifact.xctestrunPath,
    ...reasonFields,
  };
}

function recordPrepareResult(
  device: DeviceInfo,
  result: PrepareIosRunnerResult,
): PrepareIosRunnerResult {
  emitPrepareDiagnostic(device, result);
  return result;
}

function emitPrepareDiagnostic(
  device: DeviceInfo,
  result: Omit<PrepareIosRunnerResult, 'runner'>,
): void {
  emitDiagnostic({
    level: result.failureReason ? 'warn' : 'info',
    phase: 'apple_runner_prepare',
    data: {
      platform: device.platform,
      target: device.target,
      deviceId: device.id,
      cache: result.cache,
      artifact: result.artifact,
      buildMs: result.buildMs,
      connectMs: result.connectMs,
      healthCheckMs: result.healthCheckMs,
      timingContainment:
        result.buildMs === undefined
          ? { healthCheckMs: [] }
          : { connectMs: ['buildMs'], healthCheckMs: [] },
      xctestrunPath: result.xctestrunPath,
      recoveryReason: result.recoveryReason,
      failureReason: result.failureReason,
    },
  });
}
