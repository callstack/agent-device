/**
 * Commands that run over a live automation-helper session: acquisition, input, and focus reads. Session ownership itself — starting, reusing, retiring — belongs to
 * `snapshot-helper-session-lifecycle.ts`, which this module acquires through.
 */
import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import { isAdbHostRefusal } from './adb-failure.ts';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  androidCaptureFailureReasonDetail,
  androidCaptureFailureReasonFromHelperResult,
} from './snapshot-capture-failure-reason.ts';
import { readAndroidCaptureFailureReason } from '@agent-device/contracts/android-snapshot-quality';
import type {
  AndroidSnapshotHelperCaptureOptions,
  AndroidSnapshotHelperOutput,
} from './snapshot-helper-types.ts';
import { resolveAndroidSnapshotHelperCaptureOptions } from './snapshot-helper-capture.ts';
import type { AndroidSnapshotHelperInstallCheck } from './snapshot-helper-install.ts';
import {
  ANDROID_SNAPSHOT_HELPER_SESSION_MAX_COMMAND_BYTES,
  isAndroidSnapshotHelperSessionRequestTimeout,
  parseAndroidSnapshotHelperSessionTouchResponse,
  parseAndroidSnapshotHelperScreenshotBody,
  requestAndroidSnapshotHelperSessionSnapshot,
  androidSnapshotHelperSessionGenerationChanged,
  isAndroidSnapshotHelperSessionGenerationChanged,
  isAndroidSnapshotHelperSessionPeerUnverified,
  isAndroidSnapshotHelperSessionUnreached,
  sendAndroidSnapshotHelperSessionCommand,
  type AndroidSnapshotHelperSessionSendOutcome,
} from './snapshot-helper-session-protocol.ts';
import {
  acquireAndroidSnapshotHelperSession,
  forgetAndroidSnapshotHelperSessionBackoff,
  isCurrentAndroidSnapshotHelperSession,
  isAndroidHelperBorrowed,
  markAndroidSnapshotHelperSessionDead,
  recordAndroidHelperProducer,
  requireHelperAdmission,
  recordAndroidSnapshotHelperReusedCapture,
  retireFailedAndroidSnapshotHelperSession,
  stopAndroidSnapshotHelperSession,
  trackAndroidHelperRouteOperation,
  type AndroidSnapshotHelperSession,
  type AndroidSnapshotHelperSessionAcquisition,
  type AndroidSnapshotHelperSessionHelperIdentity,
} from './snapshot-helper-session-lifecycle.ts';

export async function captureAndroidSnapshotWithHelperSession(
  options: AndroidSnapshotHelperCaptureOptions,
  installCheck: AndroidSnapshotHelperInstallCheck,
): Promise<AndroidSnapshotHelperOutput | undefined> {
  const acquired = await acquireAndroidSnapshotHelperSession(options, installCheck);
  return acquired ? await captureFromAndroidSnapshotHelperSession(acquired, options) : undefined;
}

/** Captures over a ready session; `undefined` means this command retired its failed session. */
export async function captureFromAndroidSnapshotHelperSession(
  acquired: AndroidSnapshotHelperSessionAcquisition,
  options: AndroidSnapshotHelperCaptureOptions,
): Promise<AndroidSnapshotHelperOutput | undefined> {
  return await trackAndroidHelperRouteOperation(
    acquired.deviceKey,
    async () => await captureFromHeldSession(acquired, options),
  );
}

/**
 * After a refused connection, stops the session and fails if another tool still holds UiAutomation: a
 * one-shot run would be refused as well. An earlier helper that was still ending is gone by then, and
 * that run answers.
 */
export async function rejectWhileUiAutomationHeld(
  session: AndroidSnapshotHelperSession,
  cause: unknown,
  { adb, signal }: Pick<AndroidSnapshotHelperCaptureOptions, 'adb' | 'signal'>,
): Promise<void> {
  if (readAndroidCaptureFailureReason(cause) !== 'ui-automation-held') return;
  // A refused helper takes about 10 s to quit, because it waits for a connection it cannot get.
  await stopAndroidSnapshotHelperSession(session, { force: true, signal, cause });
  const { readAndroidUiAutomationHeldError } = await import('./ui-automation-holder.ts');
  const held = await readAndroidUiAutomationHeldError(adb, { signal, cause });
  signal?.throwIfAborted();
  if (!held) return;
  forgetAndroidSnapshotHelperSessionBackoff(session.identity);
  throw held;
}

async function captureFromHeldSession(
  acquired: AndroidSnapshotHelperSessionAcquisition,
  options: AndroidSnapshotHelperCaptureOptions,
): Promise<AndroidSnapshotHelperOutput | undefined> {
  const { session, deviceKey, resolved } = acquired;
  const requestedAtMs = Date.now();
  const reused = session.capturedCount > 0;
  try {
    const output = await requestAndroidSnapshotHelperSessionSnapshot({
      endpoint: session,
      commandTimeoutMs: resolved.commandTimeoutMs,
      signal: options.signal,
      idleWait: options.idleWait,
      commands: session.commands,
      stillCurrent: () => isCurrentAndroidSnapshotHelperSession(session),
      onWireFailure: () => markAndroidSnapshotHelperSessionDead(session),
    });
    session.capturedCount += 1;
    recordAndroidHelperProducer(options.ownsHelperSession === false ? 'borrowed' : session);
    if (reused) recordAndroidSnapshotHelperReusedCapture(session.identity);
    return {
      xml: output.xml,
      metadata: {
        ...output.metadata,
        transport: 'persistent-session',
        sessionReused: reused,
      },
    };
  } catch (error) {
    if (isAndroidHelperBorrowed(options.ownsHelperSession)) throw error;
    if (isAndroidSnapshotHelperSessionGenerationChanged(error)) throw error;
    // Read before the retirement below, which ends the process: a process that is still running
    // has no cause of its own to report, and the retirement never waits for one.
    const instrumentation = session.processRecord.current();
    // A new session that was never reached would fail the same way on every start, so it backs off.
    if (reused && isAndroidSnapshotHelperSessionUnreached(error)) {
      await stopGoneSession(session, 'snapshot', error, options.signal);
    } else {
      await retireFailedAndroidSnapshotHelperSession({
        session,
        command: 'snapshot',
        failedAfterMs: Date.now() - requestedAtMs,
        fallbackBudgetMs: resolveAndroidSnapshotHelperCaptureOptions(options).commandTimeoutMs,
        reusedSessionTimedOut: reused && isAndroidSnapshotHelperSessionRequestTimeout(error),
        signal: options.signal,
        cause: error,
      });
    }
    options.signal?.throwIfAborted();
    await rejectWhileUiAutomationHeld(session, error, options);
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_session_fallback',
      data: {
        deviceKey,
        reason: error instanceof Error ? error.message : String(error),
        instrumentation,
        // The typed reason the session protocol already published, not a second
        // comparison against the helper's error type: one owner, one taxonomy (#1983).
        uiAutomationConnectionTimeout:
          readAndroidCaptureFailureReason(error) === 'accessibility-timeout',
      },
    });
    return undefined;
  }
}

// Touch commands piggyback on a live snapshot session so gestures do not restart instrumentation
// (a second instrumentation for the helper package would force-stop the session that has it). They
// never start a session: without one, callers use the same helper APK through a one-shot
// `am instrument` run instead.
export type AndroidTouchHelperAction =
  | 'gesture'
  | 'viewport'
  | 'input'
  | 'screenshot'
  | 'focus'
  | 'density'
  | 'app';

/**
 * Gestures and input commands mutate the app, so their failures disclose whether input reached it. A
 * mutation failure is `unknown` unless the host adb refused the launch: an `ok=false` result carries the
 * thrown `errorType` but no count of events injected before the throw, so a parse refusal and a
 * mid-injection failure read alike.
 */
export function discloseHelperTouchDispatch(
  action: AndroidTouchHelperAction,
  error: unknown,
): unknown {
  if ((action !== 'gesture' && action !== 'input') || !(error instanceof AppError)) return error;
  const neverSent = isAdbHostRefusal(error) || error.details?.dispatched === 'no';
  return discloseDispatch(error, neverSent ? 'no' : 'unknown');
}

const MUTATING_TOUCH_ACTIONS: ReadonlySet<AndroidTouchHelperAction> = new Set([
  'gesture',
  'input',
  'app',
]);

/** The helper's own exception class for a refused injection, emitted as the structured `errorType`. */
const HELPER_INJECTION_REFUSED_ERROR_TYPE =
  'com.callstack.agentdevice.snapshothelper.InputInjectionRefused';

/** Why a touch helper gesture refuses with a dispatch verdict of its own. */
const ANDROID_TOUCH_INJECTION_REASONS = {
  // Android refused to inject one event of a touch gesture after earlier events may have reached
  // the device: `details.dispatched` is `unknown`, `details.injectedEvents` counts the earlier
  // successful injections, and the gesture is not replayed, so inspect the current UI before the
  // next command.
  injectionRefused: {
    reason: 'android-touch-injection-refused',
    commands: ['click', 'longpress', 'scroll', 'swipe', 'gesture'],
  },
} as const satisfies ReasonTable<'press'>;

export type AndroidTouchInjectionRefusal = Readonly<{
  /** The helper's structured `errorType`, kept beside the reason. */
  errorType: string;
  /** Events of the plan whose injection returned true before the refusal. */
  injectedEvents: number;
  /** MotionEvent action of the refused event, named the way the helper names it on the wire. */
  refusedEvent: string;
}>;

/**
 * The refusal a helper record names, if any: its structured `errorType` plus both evidence fields.
 * The host classifies on that value and never on the message: prose that merely reads like a
 * refusal is not one. The count must be a nonnegative safe integer written as a nonempty decimal
 * string and the event nonblank; a record missing either stays the ordinary helper failure instead
 * of a typed reason without its evidence.
 */
export function readAndroidTouchInjectionRefusal(
  record: Readonly<Record<string, string | undefined>>,
): AndroidTouchInjectionRefusal | undefined {
  if (record.errorType !== HELPER_INJECTION_REFUSED_ERROR_TYPE) return undefined;
  const injectedEvents = readRefusalCount(record.injectedEvents);
  const refusedEvent = record.refusedEvent?.trim();
  if (injectedEvents === undefined || !refusedEvent) return undefined;
  return { errorType: record.errorType, injectedEvents, refusedEvent };
}

function readRefusalCount(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

/**
 * The failure a refused injection becomes: the reason beside the dispatch evidence, so the caller
 * sees both what the framework refused and how far the plan had already reached the device. The
 * verdict stays `unknown` even at a count of zero: the plan is not replayed and an earlier contact
 * may already have changed the screen, so the caller inspects the current UI before deciding.
 */
export function androidTouchInjectionRefusedError(
  refusal: AndroidTouchInjectionRefusal,
  helper: Readonly<Record<string, string>>,
): AppError {
  return discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      `Android refused to inject the ${refusal.refusedEvent} of the touch gesture after ${refusal.injectedEvents} ${
        refusal.injectedEvents === 1 ? 'event' : 'events'
      } returned true`,
      {
        errorType: refusal.errorType,
        reason: ANDROID_TOUCH_INJECTION_REASONS.injectionRefused.reason,
        injectedEvents: refusal.injectedEvents,
        refusedEvent: refusal.refusedEvent,
        helper,
        hint: 'A false injection alone does not establish why, nor whether an earlier contact of the gesture changed the screen. Inspect the current UI before deciding the next command; the plan stops at the refusal and is never replayed.',
      },
    ),
    'unknown',
  );
}

const SESSION_COMMAND_TOO_LARGE_REASON = 'android_snapshot_helper_session_command_too_large';

type AndroidSnapshotHelperSessionTouchCommand = {
  deviceKey: string;
  /** The generation the caller chose; a replaced one throws `generation_changed` unsent. */
  session: AndroidSnapshotHelperSession;
  action: AndroidTouchHelperAction;
  helper: AndroidSnapshotHelperSessionHelperIdentity;
  payloadBase64?: string;
  rawScreenshot?: (body: Buffer) => void;
  timeoutMs: number;
  signal?: AbortSignal;
};

export async function runAndroidSnapshotHelperSessionTouchCommand(
  params: AndroidSnapshotHelperSessionTouchCommand,
): Promise<Record<string, string> | undefined> {
  return await trackAndroidHelperRouteOperation(
    params.deviceKey,
    async () => await runSessionTouchCommand(params),
  );
}

async function runSessionTouchCommand(
  params: AndroidSnapshotHelperSessionTouchCommand,
): Promise<Record<string, string> | undefined> {
  params.signal?.throwIfAborted();
  const session = await resolveSessionForTouchCommand(params);
  if (!session) return undefined;
  const frame = frameSessionTouchCommand(params);
  if (!frame) return undefined;
  const sentAtMs = Date.now();
  const outcome = await sendSessionTouchCommand(session, frame.command, params);
  if (outcome.kind === 'notSent') {
    requireHelperAdmission(params.deviceKey);
    if (isAndroidSnapshotHelperSessionGenerationChanged(outcome.error)) throw outcome.error;
    await retireUnreachedSession(session, outcome.error, Date.now() - sentAtMs, params);
    return undefined;
  }
  const headers = await readSessionTouchAnswer(session, outcome, frame.requestId, params);
  if (headers.ok !== 'true') throw sessionTouchFailure(headers, params.action);
  return headers;
}

/** The live session that runs the selected helper build; any other session is stopped. */
async function resolveSessionForTouchCommand(
  params: AndroidSnapshotHelperSessionTouchCommand,
): Promise<AndroidSnapshotHelperSession | undefined> {
  const { session } = params;
  if (!isCurrentAndroidSnapshotHelperSession(session)) {
    throw androidSnapshotHelperSessionGenerationChanged(params.action, session.port);
  }
  if (matchesSessionHelperIdentity(session.helper, params.helper)) return session;
  // A different helper binary was selected for this device (e.g. a provider-supplied artifact).
  // The live session belongs to the previous helper, so stop it and let the touch command run
  // one-shot against the selected artifact; the next snapshot restarts the session with it.
  emitDiagnostic({
    level: 'warn',
    phase: 'android_snapshot_helper_session_touch_identity_mismatch',
    data: {
      deviceKey: params.deviceKey,
      sessionHelper: session.helper,
      requestedHelper: params.helper,
    },
  });
  await stopAndroidSnapshotHelperSession(session);
  return undefined;
}

/** The command line for one session frame, or `undefined` when it does not fit one. */
function frameSessionTouchCommand(
  params: AndroidSnapshotHelperSessionTouchCommand,
): { requestId: string; command: string } | undefined {
  const requestId = `${params.action}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const command = params.payloadBase64
    ? `${params.action} ${requestId} ${params.payloadBase64}`
    : `${params.action} ${requestId}`;
  const commandBytes = Buffer.byteLength(command);
  if (commandBytes <= ANDROID_SNAPSHOT_HELPER_SESSION_MAX_COMMAND_BYTES)
    return { requestId, command };
  // The caller runs this frame one-shot in place of the session it holds. Record the decline so the
  // fallback is visible in the request diagnostics.
  emitDiagnostic({
    level: 'warn',
    phase: 'android_snapshot_helper_session_command_declined',
    data: {
      deviceKey: params.deviceKey,
      action: params.action,
      commandBytes,
      maxCommandBytes: ANDROID_SNAPSHOT_HELPER_SESSION_MAX_COMMAND_BYTES,
      reason: SESSION_COMMAND_TOO_LARGE_REASON,
    },
  });
  return undefined;
}

async function sendSessionTouchCommand(
  session: AndroidSnapshotHelperSession,
  command: string,
  params: AndroidSnapshotHelperSessionTouchCommand,
): Promise<AndroidSnapshotHelperSessionSendOutcome> {
  try {
    return await sendAndroidSnapshotHelperSessionCommand(
      session,
      command,
      params.timeoutMs,
      params.signal,
      () => isCurrentAndroidSnapshotHelperSession(session),
    );
  } catch (error) {
    // Cancelled mid-exchange: the helper may still be running the command, so it is not reused.
    await stopAndroidSnapshotHelperSession(session, { signal: params.signal, cause: error });
    throw error;
  }
}

/**
 * No command byte reached a helper, so every action may run another way: the caller falls back. A
 * listener that could not prove the secret earns the timed backoff a failed capture does, so the
 * next commands do not restart it only to refuse it again. Any other connection that ended before
 * the hello means the helper is gone, and the next command may start anew.
 */
async function retireUnreachedSession(
  session: AndroidSnapshotHelperSession,
  error: AppError,
  failedAfterMs: number,
  params: AndroidSnapshotHelperSessionTouchCommand,
): Promise<void> {
  if (isAndroidSnapshotHelperSessionPeerUnverified(error)) {
    await retireFailedAndroidSnapshotHelperSession({
      session,
      command: params.action,
      failedAfterMs,
      fallbackBudgetMs: params.timeoutMs,
      reusedSessionTimedOut: false,
      signal: params.signal,
      cause: error,
    });
    return;
  }
  await stopGoneSession(session, params.action, error, params.signal);
}

/** Stops a session whose helper is gone, with no backoff, so the next command may start anew. */
async function stopGoneSession(
  session: AndroidSnapshotHelperSession,
  command: string,
  cause: unknown,
  signal?: AbortSignal,
): Promise<void> {
  if (await stopAndroidSnapshotHelperSession(session, { signal, cause })) return;
  signal?.throwIfAborted();
  throw androidSnapshotHelperSessionGenerationChanged(command, session.port);
}

/**
 * The helper's answer to a command that left this host. When the exchange failed after it, the
 * session process can no longer be trusted and a mutation may have run, so the caller learns that
 * instead of replaying it.
 */
async function readSessionTouchAnswer(
  session: AndroidSnapshotHelperSession,
  outcome: Exclude<AndroidSnapshotHelperSessionSendOutcome, { kind: 'notSent' }>,
  requestId: string,
  params: AndroidSnapshotHelperSessionTouchCommand,
): Promise<Record<string, string>> {
  try {
    if (outcome.kind === 'sentUnknown') throw outcome.error;
    const headers = parseAndroidSnapshotHelperSessionTouchResponse(outcome.response, requestId);
    if (params.action === 'screenshot' && headers.ok === 'true') {
      const body = parseAndroidSnapshotHelperScreenshotBody(headers, outcome.body);
      params.rawScreenshot?.(body);
    }
    return headers;
  } catch (error) {
    const stopped = await stopAndroidSnapshotHelperSession(session, {
      signal: params.signal,
      cause: error,
    });
    // A replaced read must not fall back; a mutation reports what it may have done.
    if (!stopped && !MUTATING_TOUCH_ACTIONS.has(params.action)) {
      throw androidSnapshotHelperSessionGenerationChanged(params.action, session.port);
    }
    throw discloseHelperTouchDispatch(params.action, error);
  }
}

/** The helper ran and reported a structured failure; the session itself stays healthy. */
function sessionTouchFailure(
  headers: Record<string, string>,
  action: AndroidTouchHelperAction,
): unknown {
  const refusal = readAndroidTouchInjectionRefusal(headers);
  if (refusal) return androidTouchInjectionRefusedError(refusal, headers);
  const reason = androidCaptureFailureReasonFromHelperResult(headers);
  const failure = new AppError(
    'COMMAND_FAILED',
    headers.message || headers.errorType || `Android automation helper ${action} failed`,
    {
      errorType: headers.errorType,
      helper: headers,
      ...(reason === 'ui-automation-held' ? androidCaptureFailureReasonDetail(reason) : {}),
    },
  );
  return action === 'input' && headers.injected === 'false'
    ? discloseDispatch(failure, 'no')
    : discloseHelperTouchDispatch(action, failure);
}

/**
 * A session serves a command only when it runs exactly the build the command selected: the same
 * package, runner, versionCode and APK digest. `helperVersion` is the release label of that build,
 * so it adds nothing to the match.
 */
function matchesSessionHelperIdentity(
  session: AndroidSnapshotHelperSessionHelperIdentity,
  requested: AndroidSnapshotHelperSessionHelperIdentity,
): boolean {
  return (
    session.packageName === requested.packageName &&
    session.runner === requested.runner &&
    session.helperVersionCode === requested.helperVersionCode &&
    session.sha256 === requested.sha256
  );
}
