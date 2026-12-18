/**
 * Commands that run over a live automation-helper session: acquisition, input, and focus reads. Session ownership itself — starting, reusing, retiring — belongs to
 * `snapshot-helper-session-lifecycle.ts`, which this module acquires through.
 */
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { isAdbHostRefusal } from './adb-failure.ts';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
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
  requestAndroidSnapshotHelperSessionSnapshot,
  androidSnapshotHelperSessionGenerationChanged,
  isAndroidSnapshotHelperSessionGenerationChanged,
  isAndroidSnapshotHelperSessionPeerUnverified,
  sendAndroidSnapshotHelperSessionCommand,
  type AndroidSnapshotHelperSessionSendOutcome,
} from './snapshot-helper-session-protocol.ts';
import {
  acquireAndroidSnapshotHelperSession,
  getLiveAndroidSnapshotHelperSession,
  isCurrentAndroidSnapshotHelperSession,
  markAndroidSnapshotHelperSessionDead,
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

/**
 * Captures over a session that is ready; `undefined` means the session failed and was retired. A
 * generation another command replaced throws its typed reason instead: the caller must not launch
 * one-shot instrumentation over the replacement.
 */
export async function captureFromAndroidSnapshotHelperSession(
  acquired: AndroidSnapshotHelperSessionAcquisition,
  options: AndroidSnapshotHelperCaptureOptions,
): Promise<AndroidSnapshotHelperOutput | undefined> {
  return await trackAndroidHelperRouteOperation(
    acquired.deviceKey,
    async () => await captureFromHeldSession(acquired, options),
  );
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
    if (options.ownsHelperSession === false) throw error;
    // Another command replaced this generation; its failure is not this helper build's, so it earns
    // no backoff, and it is the caller's to answer without disturbing the replacement.
    if (isAndroidSnapshotHelperSessionGenerationChanged(error)) throw error;
    // Read before the retirement below, which ends the process: a process that is still running
    // has no cause of its own to report, and the retirement never waits for one.
    const instrumentation = session.processRecord.current();
    await retireFailedAndroidSnapshotHelperSession({
      session,
      failedAfterMs: Date.now() - requestedAtMs,
      fallbackBudgetMs: resolveAndroidSnapshotHelperCaptureOptions(options).commandTimeoutMs,
      reusedSessionTimedOut: reused && isAndroidSnapshotHelperSessionRequestTimeout(error),
      signal: options.signal,
      cause: error,
    });
    options.signal?.throwIfAborted();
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

const SESSION_COMMAND_TOO_LARGE_REASON = 'android_snapshot_helper_session_command_too_large';

type AndroidSnapshotHelperSessionTouchCommand = {
  deviceKey: string;
  /**
   * The generation the caller already chose. A command that was replaced since then is not sent
   * to the replacement; the caller falls back as for any command that was never sent.
   */
  session?: AndroidSnapshotHelperSession;
  action: AndroidTouchHelperAction;
  helper: AndroidSnapshotHelperSessionHelperIdentity;
  payloadBase64?: string;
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
    // A replaced generation is not this command's to retire, nor a reason to run one-shot over it.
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
  // A held generation that was replaced is refused, never run one-shot over its replacement.
  if (params.session && !isCurrentAndroidSnapshotHelperSession(params.session)) {
    throw androidSnapshotHelperSessionGenerationChanged(params.action, params.session.port);
  }
  const session = params.session ?? (await getLiveAndroidSnapshotHelperSession(params.deviceKey));
  if (!session || matchesSessionHelperIdentity(session.helper, params.helper)) return session;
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
  await stopAndroidSnapshotHelperSession(params.deviceKey, { generation: session });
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
  // The caller's one-shot path is correct for this frame alone: the session stays live for the
  // commands that fit. Record the decline so the fallback is visible in the request diagnostics.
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
    await stopAndroidSnapshotHelperSession(params.deviceKey, {
      generation: session,
      signal: params.signal,
      cause: error,
    });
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
      failedAfterMs,
      fallbackBudgetMs: params.timeoutMs,
      reusedSessionTimedOut: false,
      signal: params.signal,
      cause: error,
    });
    return;
  }
  await stopAndroidSnapshotHelperSession(params.deviceKey, {
    generation: session,
    signal: params.signal,
    cause: error,
  });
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
    return parseAndroidSnapshotHelperSessionTouchResponse(outcome.response, requestId);
  } catch (error) {
    await stopAndroidSnapshotHelperSession(params.deviceKey, {
      generation: session,
      signal: params.signal,
      cause: error,
    });
    throw discloseHelperTouchDispatch(params.action, error);
  }
}

/** The helper ran and reported a structured failure; the session itself stays healthy. */
function sessionTouchFailure(
  headers: Record<string, string>,
  action: AndroidTouchHelperAction,
): unknown {
  const failure = new AppError(
    'COMMAND_FAILED',
    headers.message || headers.errorType || `Android automation helper ${action} failed`,
    { errorType: headers.errorType, helper: headers },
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
