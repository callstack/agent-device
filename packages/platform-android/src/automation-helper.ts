import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  getLiveAndroidSnapshotHelperSession,
  isCurrentAndroidSnapshotHelperSession,
  requireHelperAdmission,
  stopAndroidSnapshotHelperSession,
} from './snapshot-helper-session-lifecycle.ts';
import { emitDiagnostic, getDiagnosticsMeta } from '@agent-device/host-kit/diagnostics';
import { getRequestDeadlineMs } from '@agent-device/host-kit/request';
import type { DeadlineClock } from '@agent-device/host-kit/retry';
import {
  bindAndroidHelperRoute,
  getAndroidSnapshotHelperSessionDeviceKey,
  isAndroidHelperAdmissionRevoked,
} from './snapshot-helper-retirement.ts';
import { runAndroidSnapshotHelperSessionTouchCommand } from './snapshot-helper-session.ts';
import {
  androidSnapshotHelperSessionGenerationChanged,
  isAndroidSnapshotHelperSessionGenerationChanged,
} from './snapshot-helper-session-protocol.ts';
import {
  planAndroidAutomationHelper,
  androidAutomationHelperIdentity,
} from './automation-helper-artifact.ts';

export type AndroidHelperInput =
  | { kind: 'tap'; x: number; y: number }
  | { kind: 'key'; keyCode: number }
  | { kind: 'fill'; x: number; y: number; text: string };

type AndroidAutomationRequest =
  | { action: 'input'; input: AndroidHelperInput }
  | { action: 'app'; input: { kind: 'open'; packageName: string }; signal: AbortSignal }
  | { action: 'screenshot' }
  | { action: 'focus' }
  | { action: 'density'; signal?: AbortSignal }
  | { action: 'window-displays'; deadline: DeadlineClock; signal?: AbortSignal };

type AndroidHelperFocus = { focusedPackage?: string; windowType?: string };
/**
 * `displays` is absent when the helper predates the display headers or could not read its displays.
 * `rotationIndex` is the default display's logical `Surface.ROTATION_*` index, absent when the
 * display turned during the capture or the read failed.
 */
export type AndroidHelperScreenshot = {
  png: Buffer;
  displays?: { count: number; rotationIndex?: number; pixelDensity?: number };
};
type AndroidHelperAppResult =
  | { kind: 'component-unavailable' }
  | { kind: 'launched'; output: string };

const ACTION_POLICY = {
  // Less the 5 s answer margin, a 40 s helper budget lets a start refused at once still afford its
  // one retry (PressSequence.RETRY_WORST_CASE_MS, 35 s); a later refusal is not retried.
  input: { mutation: true, timeoutMs: 45_000 },
  app: { mutation: true, timeoutMs: 30_000 },
  screenshot: { mutation: false, timeoutMs: 30_000 },
  focus: { mutation: false, timeoutMs: 2_000 },
  density: { mutation: false, timeoutMs: 2_000 },
  'window-displays': { mutation: false },
} as const;

/** The helper must answer input this long before the host timeout so its typed result arrives. */
const INPUT_ANSWER_MARGIN_MS = 5_000;

/**
 * The least wait a press is sent with: one injection attempt round trip. On an emulator a whole
 * press takes 0.25-0.4 s through the helper or `adb shell input`, so 2 s keeps a wide margin;
 * with less, neither path can be expected to answer before the host stops waiting.
 */
const MIN_INPUT_ATTEMPT_MS = 2_000;

/** Reuses the session's automation context without starting instrumentation for sessionless input. */
export function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: Extract<AndroidAutomationRequest, { action: 'input' }>,
): Promise<true | undefined>;
export function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: Extract<AndroidAutomationRequest, { action: 'screenshot' }>,
): Promise<AndroidHelperScreenshot | undefined>;
export function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: Extract<AndroidAutomationRequest, { action: 'focus' }>,
): Promise<AndroidHelperFocus | undefined>;
export function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: Extract<AndroidAutomationRequest, { action: 'density' }>,
): Promise<number | undefined>;
export function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: Extract<AndroidAutomationRequest, { action: 'window-displays' }>,
): Promise<string | undefined>;
export function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: Extract<AndroidAutomationRequest, { action: 'app' }>,
): Promise<AndroidHelperAppResult | undefined>;
export async function runAndroidAutomationHelper(
  device: DeviceInfo,
  request: AndroidAutomationRequest,
): Promise<
  | true
  | number
  | string
  | AndroidHelperAppResult
  | AndroidHelperScreenshot
  | AndroidHelperFocus
  | undefined
> {
  const { action } = request;
  const signal = 'signal' in request ? request.signal : undefined;
  signal?.throwIfAborted();
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(device);
  const session = await getLiveAndroidSnapshotHelperSession(deviceKey);
  if (!session?.commands.has(action)) return undefined;
  if (request.action === 'window-displays' && request.deadline.isExpired()) return undefined;
  const inputTimeoutMs = action === 'input' ? admitInputTimeoutMs() : undefined;
  try {
    const { artifact } = await planAndroidAutomationHelper(
      bindAndroidHelperRoute(device, signal),
      signal,
    );
    signal?.throwIfAborted();
    const timeoutMs =
      request.action === 'window-displays'
        ? request.deadline.remainingMs()
        : (inputTimeoutMs ?? ACTION_POLICY[request.action].timeoutMs);
    if (timeoutMs <= 0) return undefined;
    const headers = await runAndroidSnapshotHelperSessionTouchCommand({
      deviceKey,
      session,
      action,
      helper: androidAutomationHelperIdentity(artifact),
      signal,
      payloadBase64: encodeHelperPayload(request, timeoutMs),
      timeoutMs,
    });
    if (action === 'window-displays') {
      requireHelperAdmission(deviceKey, session.epoch);
      if (headers && !isCurrentAndroidSnapshotHelperSession(session)) {
        throw androidSnapshotHelperSessionGenerationChanged(action, session.port);
      }
    }
    if (!headers) return undefined;
    switch (action) {
      case 'input':
        return true;
      case 'screenshot':
        return {
          png: decodeHelperPayload(headers, 'payloadBase64', false),
          displays: decodeHelperDisplays(headers),
        };
      case 'focus':
        return { focusedPackage: headers.focusedPackage, windowType: headers.windowType };
      case 'density':
        return decodeHelperDensity(headers);
      case 'window-displays':
        return decodeHelperPayload(headers, 'payloadBase64', false).toString('utf8');
      case 'app':
        return headers.componentUnavailable === 'true'
          ? { kind: 'component-unavailable' }
          : {
              kind: 'launched',
              output: decodeHelperPayload(headers, 'launchOutputBase64', true).toString('utf8'),
            };
    }
  } catch (error) {
    if (shouldRethrowHelperError(request, error)) throw error;
    signal?.throwIfAborted();
    await stopAndroidSnapshotHelperSession(session);
    if (action === 'window-displays') requireHelperAdmission(deviceKey, session.epoch);
    emitDiagnostic({
      level: 'warn',
      phase: `android_helper_${action}_fallback`,
      data: {
        error: error instanceof Error ? error.message : String(error),
        dispatched: error instanceof AppError ? error.details?.dispatched : undefined,
      },
    });
    return undefined;
  }
}

const FILL_NO_EDITABLE_TARGET_MESSAGE = 'No editable field at the fill point';

function isFinalFillRefusal(request: AndroidAutomationRequest, error: unknown): boolean {
  return (
    request.action === 'input' &&
    request.input.kind === 'fill' &&
    error instanceof AppError &&
    error.message === FILL_NO_EDITABLE_TARGET_MESSAGE
  );
}

function shouldRethrowHelperError(request: AndroidAutomationRequest, error: unknown): boolean {
  if (request.action === 'window-displays') {
    return (
      request.signal?.aborted === true ||
      isAndroidHelperAdmissionRevoked(error) ||
      isAndroidSnapshotHelperSessionGenerationChanged(error)
    );
  }
  if (isFinalFillRefusal(request, error)) return true;
  return (
    ACTION_POLICY[request.action].mutation &&
    !(error instanceof AppError && error.details?.dispatched === 'no')
  );
}

function decodeHelperDisplays(
  headers: Record<string, string>,
): AndroidHelperScreenshot['displays'] {
  const count = decodeHelperIndex(headers.displayCount);
  if (count === undefined) return undefined;
  const rotationIndex = decodeHelperIndex(headers.displayRotation);
  if (rotationIndex === undefined) return { count };
  return { count, rotationIndex, pixelDensity: decodeHelperDensity(headers) };
}

function decodeHelperDensity(headers: Record<string, string>): number | undefined {
  const dpi = decodeHelperIndex(headers.densityDpi);
  return dpi ? dpi / 160 : undefined;
}

function decodeHelperIndex(value: string | undefined): number | undefined {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

const ANDROID_HELPER_INPUT_REASONS = {
  // The request had no room left for one helper input attempt, so nothing was sent.
  budgetExhausted: { reason: 'android-input-budget-exhausted' },
} as const satisfies ReasonTable<'android input'>;

/**
 * The host waits for input up to its cap, or until the request's own deadline when that is sooner.
 * A request with no room for one attempt is refused before anything is sent. The refusal is thrown
 * before the helper call's fallback on purpose: that path stops the shared session, and
 * `adb shell input` could not answer in that time either.
 */
function admitInputTimeoutMs(): number {
  const capMs = ACTION_POLICY.input.timeoutMs;
  const requestDeadlineMs = getRequestDeadlineMs(getDiagnosticsMeta().requestId);
  const timeoutMs =
    requestDeadlineMs === undefined
      ? capMs
      : Math.max(0, Math.min(capMs, requestDeadlineMs - Date.now()));
  if (timeoutMs < MIN_INPUT_ATTEMPT_MS) {
    throw new AppError(
      'COMMAND_FAILED',
      'Android input was not sent: the request has too little time left for one attempt',
      {
        reason: ANDROID_HELPER_INPUT_REASONS.budgetExhausted.reason,
        remainingMs: timeoutMs,
        minimumMs: MIN_INPUT_ATTEMPT_MS,
        dispatched: 'no',
      },
    );
  }
  return timeoutMs;
}

function encodeHelperPayload(
  request: AndroidAutomationRequest,
  timeoutMs: number,
): string | undefined {
  if (!('input' in request)) return undefined;
  const payload =
    request.action === 'input'
      ? { ...request.input, budgetMs: Math.max(0, timeoutMs - INPUT_ANSWER_MARGIN_MS) }
      : request.input;
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

function decodeHelperPayload(
  headers: Record<string, string>,
  field: string,
  allowEmpty: boolean,
): Buffer {
  const encoded = headers[field];
  const bytes = encoded === undefined ? undefined : Buffer.from(encoded, 'base64');
  if (!bytes || (!allowEmpty && bytes.length === 0) || bytes.toString('base64') !== encoded) {
    throw new AppError('COMMAND_FAILED', 'Android automation helper returned malformed payload', {
      field,
    });
  }
  return bytes;
}
