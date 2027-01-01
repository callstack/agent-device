import {
  AppError,
  createRequestCanceledError,
  discloseDispatch,
  toAppErrorCode,
  type AppErrorCode,
  type DispatchDisclosure,
} from '@agent-device/kernel/errors';
import crypto from 'node:crypto';
import type {
  RunnerCommand,
  RunnerSequenceOrientation,
  RunnerSequenceStep,
} from './runner-command-types.ts';
import { getRequestSignal, isRequestCanceled } from './host.ts';
import {
  RUNNER_ERROR_CODES,
  RUNNER_ERROR_REASONS,
  type RunnerTableErrorCode,
} from './runner-error-codes.ts';

export {
  RUNNER_ERROR_CODES,
  RUNNER_ERROR_REASONS,
  RUNNER_PASS_THROUGH_CODES,
  type RunnerErrorCodeRow,
  type RunnerTableErrorCode,
} from './runner-error-codes.ts';

/**
 * The runner's own code for refusing a repeat of a `commandId` it already finished, when that
 * command's classification keeps no response body to replay. The command journal answers this; no
 * command ran for the repeat. It is therefore silent about the runner's main thread, and a caller
 * must not read it as drained occupancy ({@link runnerMainThreadOccupancyReport}).
 */
export const COMMAND_ALREADY_FINISHED_RUNNER_CODE: RunnerTableErrorCode =
  'COMMAND_ALREADY_FINISHED';

/** The longest readiness preflight a ready runner session pays before a conservative command. */
export const RUNNER_READY_PREFLIGHT_TIMEOUT_MS = 1_000;

/**
 * The runner's own code for a command it refused because abandoned main-thread work has occupied it
 * past the wedge threshold (#1105). Like `RUNNER_BUSY`, the refused command never ran.
 */
export const RUNNER_WEDGED_RUNNER_CODE: RunnerTableErrorCode = 'RUNNER_WEDGED';

export type {
  RunnerCommand,
  RunnerSequenceOrientation,
  RunnerSequenceStep,
  RunnerSnapshotBridgeRequest,
} from './runner-command-types.ts';

export function resolveRunnerRequestSignal(options: {
  requestId?: string;
  signal?: AbortSignal;
}): AbortSignal | undefined {
  const registeredSignal = getRequestSignal(options.requestId);
  if (!options.signal) return registeredSignal;
  if (!registeredSignal || registeredSignal === options.signal) return options.signal;
  return AbortSignal.any([registeredSignal, options.signal]);
}

type RunnerRequestSignalOptions = {
  requestId?: string;
  signal?: AbortSignal;
};

/**
 * Whether an abort reason is a caller's own deadline rather than a cancelled request. A `wait`
 * bounds each poll with an abort signal whose reason is a `TimeoutError` (`runWithinWaitDeadline`);
 * a cancelled request aborts through the registered request signal or the cancellation registry.
 * The typed reason decides, never the error text the transport threw on abort.
 */
export function isCallerDeadlineAbortReason(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === 'TimeoutError';
}

/**
 * Whether the caller's own deadline ended this command, as opposed to the request being cancelled.
 * A deadline that lands mid-fetch (surfacing as whatever the transport threw on abort) is read the
 * same way as one that wakes a delay.
 */
export function callerDeadlineExpired(options: RunnerRequestSignalOptions): boolean {
  if (isRequestCanceled(options.requestId) || getRequestSignal(options.requestId)?.aborted) {
    return false;
  }
  return options.signal?.aborted === true && isCallerDeadlineAbortReason(options.signal.reason);
}

/**
 * The signal a runner start reacts to. A cancelled request (client disconnect) must kill the
 * blocking xctestrun build and the runner launch instead of orphaning them, so the registered request
 * signal passes through untouched. A caller's own deadline must not: the runner start it interrupts
 * is the one the retry needs, and a start that pays itself again on every short-timeout poll never
 * finishes on a slow host (#2894). The start keeps going on its own startup budget, and the caller's
 * command is still cut off by its unfiltered signal once the runner answers.
 */
export function resolveRunnerStartupSignal(
  options: RunnerRequestSignalOptions,
): AbortSignal | undefined {
  const registeredSignal = getRequestSignal(options.requestId);
  const callerSignal = options.signal;
  if (!callerSignal || callerSignal === registeredSignal) return registeredSignal;
  // The caller signal is filtered through its own controller, so a deadline never reaches the
  // start; the registered signal is composed with `AbortSignal.any`, which detaches its own
  // listener once the composed signal settles, so a request that polls many times does not
  // accumulate listeners on its long-lived cancellation signal.
  const filtered = new AbortController();
  const forward = () => {
    if (!isCallerDeadlineAbortReason(callerSignal.reason)) filtered.abort(callerSignal.reason);
  };
  if (callerSignal.aborted) forward();
  else callerSignal.addEventListener('abort', forward, { once: true });
  return registeredSignal ? AbortSignal.any([registeredSignal, filtered.signal]) : filtered.signal;
}

/**
 * The code the XCTest runner answers with when it declines to place a scroll gesture under the
 * on-screen keyboard (#2500). It is the runner's own vocabulary, so it is declared here beside the
 * table row that keeps it off the wire, and the Apple scroll owner matches it on
 * `details.runnerErrorCode` rather than on error text.
 */
export const SCROLL_KEYBOARD_OCCLUDES_SURFACE_RUNNER_CODE: RunnerTableErrorCode =
  'SCROLL_KEYBOARD_OCCLUDES_SURFACE';

/**
 * The runner codes for a synthesized tap, long press, scroll, or planned gesture on iOS; the CLI `swipe` is
 * a planned fling gesture. Both are rows of {@link RUNNER_ERROR_CODES}.
 * NOT_DISPATCHED: the event synthesis refused before any of its events reached XCTest, so the
 * command sent nothing. OUTCOME_UNKNOWN: failed after its events reached XCTest, so it may have run;
 * the runner never falls back to repeat it. Any other refusal, a platform one included, keeps
 * UNSUPPORTED_OPERATION.
 */
const SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN_RUNNER_CODE: RunnerTableErrorCode =
  'SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN';

/**
 * The runner codes for an iOS `back` swipe, rows of {@link RUNNER_ERROR_CODES}. BACK_SWIPE_NO_CHANGE:
 * the swipe was sent and the screen did not change. BACK_SWIPE_UNVERIFIED: the swipe was sent but
 * the screen kept changing before it or could not be sampled after it. Both ran the swipe, so they
 * stay `unknown`. BACK_SWIPE_NOT_DISPATCHED: the swipe was refused before any touch went down.
 */
const BACK_SWIPE_NO_CHANGE_RUNNER_CODE: RunnerTableErrorCode = 'BACK_SWIPE_NO_CHANGE';

/**
 * `details.reason` for the runner codes a consumer acts on, derived from {@link RUNNER_ERROR_CODES}
 * so the published union cannot drift from the rows that publish it.
 */
export type RunnerReportedErrorReason = {
  [Code in keyof typeof RUNNER_ERROR_CODES]: (typeof RUNNER_ERROR_CODES)[Code] extends {
    reason: infer Reason;
  }
    ? Reason
    : never;
}[keyof typeof RUNNER_ERROR_CODES];

/** A row of {@link RUNNER_ERROR_CODES} as a reader sees it, with the reason union applied. */
export type RunnerErrorCodeRowView = Readonly<{
  dispatched: DispatchDisclosure;
  reason?: RunnerReportedErrorReason;
  diagnosticOnly?: Readonly<{ retriable?: boolean; wireCode?: AppErrorCode }>;
}>;

/** The one row for a runner-reported code, or undefined for a code the table does not declare. */
function runnerErrorCodeRow(
  runnerErrorCode: string | undefined,
): RunnerErrorCodeRowView | undefined {
  if (runnerErrorCode === undefined || !Object.hasOwn(RUNNER_ERROR_CODES, runnerErrorCode)) {
    return undefined;
  }
  return RUNNER_ERROR_CODES[runnerErrorCode as keyof typeof RUNNER_ERROR_CODES];
}

/** Wire code plus the details every path must publish for one runner-reported error code. */
export type RunnerReportedErrorClass = Readonly<{
  code: AppError['code'];
  details: Readonly<{
    runnerErrorCode?: string;
    retriable?: true;
    reason?: RunnerReportedErrorReason;
    dispatched: DispatchDisclosure;
  }>;
}>;

/** Classifies live and retained runner failures from the original protocol code. */
export function classifyRunnerReportedError(
  runnerErrorCode: string | undefined,
  scrubText?: (text: string) => string,
): RunnerReportedErrorClass {
  const row = runnerErrorCodeRow(runnerErrorCode);
  // A code the table does not declare carries no dispatch evidence, so it publishes `unknown`.
  const dispatched = row?.dispatched ?? 'unknown';
  return Object.freeze({
    code:
      row?.diagnosticOnly !== undefined
        ? (row.diagnosticOnly.wireCode ?? 'COMMAND_FAILED')
        : toAppErrorCode(runnerErrorCode),
    details: Object.freeze({
      runnerErrorCode:
        row || runnerErrorCode === undefined
          ? runnerErrorCode
          : (scrubText?.(runnerErrorCode) ?? runnerErrorCode),
      ...(row?.diagnosticOnly?.retriable === true ? { retriable: true as const } : {}),
      ...(row?.reason === undefined ? {} : { reason: row.reason }),
      dispatched,
    }),
  });
}

export type RunnerResponsePayload = {
  ok?: unknown;
  error?: {
    code?: unknown;
    message?: unknown;
    hint?: unknown;
    dismissControls?: unknown;
    alertTitle?: unknown;
    alertButtons?: unknown;
    barTitleBefore?: unknown;
    barTitleAfter?: unknown;
    actual?: unknown;
  };
  data?: unknown;
};

/**
 * One entry of `details.dismissControls`: a control the caller may press to leave the screen an iOS
 * `back` could not, such as a full-screen modal's Close button. `selector` presses it without a new
 * snapshot. It is a selector, not a ref: back is a mutation, so it expires the session's ref frame
 * before it swipes (ADR 0014), and the runner reads no snapshot tree to mint refs from.
 */
export type BackDismissControl = Readonly<{ selector: string; label: string; identifier?: string }>;

/**
 * The dismiss controls the runner names on a `BACK_SWIPE_NO_CHANGE` refusal, each with its selector.
 * The runner's `pressBy` names the attribute no other button shares. Both forms carry `role=button`,
 * which scopes the match to the buttons the runner checked, and resolves through the snapshot tree:
 * `identifier` becomes `role=button id="…"`, and `label` becomes `role=button label="…"`. Other codes, and entries that are not
 * `{ label, identifier?, pressBy }` objects, publish nothing.
 */
function readBackDismissControls(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
): BackDismissControl[] {
  if (runnerErrorCode !== BACK_SWIPE_NO_CHANGE_RUNNER_CODE) return [];
  const entries = error?.dismissControls;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown): BackDismissControl[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { label, identifier, pressBy } = entry as {
      label?: unknown;
      identifier?: unknown;
      pressBy?: unknown;
    };
    if (typeof label !== 'string') return [];
    const id = typeof identifier === 'string' && identifier.length > 0 ? identifier : undefined;
    const selector =
      pressBy === 'identifier' && id !== undefined
        ? `role=button id=${JSON.stringify(id)}`
        : pressBy === 'label' && label.length > 0
          ? `role=button label=${JSON.stringify(label)}`
          : undefined;
    if (selector === undefined) return [];
    return [{ selector, label, ...(id === undefined ? {} : { identifier: id }) }];
  });
}

/**
 * The alert a refused `accept` or `dismiss` saw: its title and its enabled buttons' labels, which
 * `--label` takes verbatim. Other codes publish nothing.
 */
export function readAlertChoiceRefusal(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
): Readonly<{ alertTitle?: string; alertButtons?: string[] }> {
  if (
    runnerErrorCode !== ('ALERT_BUTTON_NOT_FOUND' satisfies RunnerTableErrorCode) &&
    runnerErrorCode !== ('ALERT_BUTTON_AMBIGUOUS' satisfies RunnerTableErrorCode)
  ) {
    return {};
  }
  const { alertTitle: title, alertButtons: buttons } = error ?? {};
  return {
    ...(typeof title === 'string' ? { alertTitle: title } : {}),
    ...(Array.isArray(buttons)
      ? { alertButtons: buttons.filter((label): label is string => typeof label === 'string') }
      : {}),
  };
}

/**
 * The navigation bar title before and after an iOS `back` tap, when that title was the only change
 * the runner saw. A screen that refuses to close can retitle its bar too, so the outcome stays
 * unknown. Other codes, and a pair with a missing title, publish nothing.
 */
function readBackBarTitles(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
  scrubText: (text: string) => string,
): Readonly<{ barTitleBefore?: string; barTitleAfter?: string }> {
  if (runnerErrorCode !== ('BACK_SWIPE_UNVERIFIED' satisfies RunnerTableErrorCode)) return {};
  const { barTitleBefore: before, barTitleAfter: after } = error ?? {};
  if (typeof before !== 'string' || typeof after !== 'string') return {};
  return { barTitleBefore: scrubText(before), barTitleAfter: scrubText(after) };
}

/** The field's value on an iOS `TEXT_ENTRY_MISMATCH`, absent when unreadable or ambiguous. */
export function readTextEntryMismatchActual(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
  scrubText: (text: string) => string,
): Readonly<{ actual?: string }> {
  return runnerErrorCode === 'TEXT_ENTRY_MISMATCH' && typeof error?.actual === 'string'
    ? { actual: scrubText(error.actual) }
    : {};
}

/** The refusal hint once dismiss controls are known; the runner's own hint otherwise. */
function backDismissHint(controls: readonly BackDismissControl[]): string | undefined {
  const [only] = controls;
  if (only === undefined) return undefined;
  return controls.length === 1
    ? `Press '${only.selector}' to dismiss this screen; back only pops the navigation stack.`
    : 'Press one of details.dismissControls by its selector to dismiss this screen; back only pops the navigation stack.';
}

/** Decodes command, retained journal, and adoption replies with the same envelope rules. */
export function decodeRunnerResponseBody(
  text: string,
  scrubText?: (text: string) => string,
): RunnerResponsePayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError('COMMAND_FAILED', 'Invalid runner response', {
      text: scrubText?.(text) ?? text,
    });
  }
  return parsed as RunnerResponsePayload;
}

/** The runner's `ok` is a Swift `Bool`, so only the literal `true` is an answer. */
export function isRunnerResponseOk(payload: RunnerResponsePayload): boolean {
  return payload.ok === true;
}

export function readRunnerResponseData(payload: RunnerResponsePayload): Record<string, unknown> {
  if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) return {};
  return payload.data as Record<string, unknown>;
}

export function buildRunnerResponseError(
  payload: RunnerResponsePayload,
  logPath?: string,
  diagnostics?: NonNullable<RunnerEndpoint['http']>['diagnostics'],
): AppError {
  const rawCode = payload.error?.code;
  const runnerErrorCode = typeof rawCode === 'string' ? rawCode.trim() || undefined : undefined;
  const text = diagnostics?.scrubText ?? ((value) => value);
  const errorMessage =
    typeof payload.error?.message === 'string' ? text(payload.error.message) : undefined;
  const hint = typeof payload.error?.hint === 'string' ? text(payload.error.hint) : undefined;
  const classification = classifyRunnerReportedError(runnerErrorCode, text);
  const dismissControls = readBackDismissControls(runnerErrorCode, payload.error).filter(
    (control) => !diagnostics || diagnostics.scrubPayload(control) === control,
  );
  return new AppError(classification.code, errorMessage ?? 'Runner error', {
    runner: diagnostics ? diagnostics.scrubPayload(payload) : payload,
    ...classification.details,
    ...(dismissControls.length > 0 ? { dismissControls } : {}),
    ...readAlertChoiceRefusal(runnerErrorCode, payload.error),
    ...readBackBarTitles(runnerErrorCode, payload.error, text),
    ...readTextEntryMismatchActual(runnerErrorCode, payload.error, text),
    xcodebuild: { exitCode: 1, stdout: '', stderr: '' },
    hint: backDismissHint(dismissControls) ?? hint,
    logPath,
  });
}

export function withRunnerCommandId(command: RunnerCommand): RunnerCommand {
  if (command.command === 'status') return command;
  if (command.commandId?.trim()) return command;
  return { ...command, commandId: createRunnerCommandId() };
}

function createRunnerCommandId(): string {
  return `runner-${crypto.randomUUID()}`;
}

export function assertRunnerRequestActive(requestId: string | undefined): void {
  if (!isRequestCanceled(requestId)) return;
  throw createRequestCanceledError();
}

const RUNNER_TOKEN_HEADER = 'X-Agent-Device-Runner-Token';
const RUNNER_TOKEN_ENFORCED_HEADER = 'X-Agent-Device-Runner-Auth';
const RUNNER_TOKEN_BYTES = 24;

/** How to reach one runner generation: its listener port and the token it requires. */
export type RunnerEndpoint = Readonly<{
  port: number;
  token: string;
  /** A provider's authenticated forwarding route; omitted for local and USB runners. */
  http?: Readonly<{
    url: string;
    headers?: Readonly<Record<string, string>>;
    diagnostics?: Readonly<{
      scrubText(text: string): string;
      scrubPayload(payload: unknown): unknown;
    }>;
  }>;
}>;

export function mintRunnerToken(): string {
  return crypto.randomBytes(RUNNER_TOKEN_BYTES).toString('base64url');
}

/** What the runner reads at launch to open its listener; see `RunnerTests+Environment.swift`. */
export function runnerListenerEnv(
  endpoint: RunnerEndpoint,
  bindAddress?: string,
): Record<string, string> {
  return {
    AGENT_DEVICE_RUNNER_PORT: String(endpoint.port),
    AGENT_DEVICE_RUNNER_TOKEN: endpoint.token,
    ...(bindAddress ? { AGENT_DEVICE_RUNNER_BIND_IP: bindAddress } : {}),
  };
}

export function runnerRequestHeaders(endpoint: RunnerEndpoint): Record<string, string> {
  return { 'Content-Type': 'application/json', [RUNNER_TOKEN_HEADER]: endpoint.token };
}

/**
 * Passes a reply only from a runner that declares it requires the token. A runner built before the
 * token existed listens without one, so it is refused rather than driven.
 */
export function requireTokenEnforcingRunner(response: Response): Response {
  if (response.headers.get(RUNNER_TOKEN_ENFORCED_HEADER) === 'required') return response;
  throw new AppError('COMMAND_FAILED', 'XCTest runner does not require a listener token', {
    reason: RUNNER_ERROR_REASONS.tokenUnsupported.reason,
    hint: 'Rebuild the runner with this agent-device version. A configured iosXctestrunFile must come from the same version.',
  });
}

export const SEQUENCEABLE_RUNNER_STEP_KINDS = ['tap', 'doubleTap', 'longPress'] as const;
export type SequenceableRunnerStepKind = (typeof SEQUENCEABLE_RUNNER_STEP_KINDS)[number];

/**
 * Hard cap on steps per `sequence` request. Two constraints set this bound:
 * - The retained journal response stays well under the 16KB cap: 20 steps x ~150B
 *   per-step result (~3-4KB worst case) leaves ample headroom for lost-response recovery.
 * - It bounds the UI-uncertainty window when a transport response is lost mid-sequence —
 *   at most 20 ordered mutating steps can have run unobserved.
 * Longer daemon-side series chunk into ceil(N/20) requests (still stop-on-failure across chunks).
 */
export const MAX_RUNNER_SEQUENCE_STEPS = 20;

// The runner clamps durationMs to 16..10000 (RunnerTests+SequenceExecution.swift), so the
// validator only guards the upper bound and finiteness; the floor is the runner's job. This keeps
// legal CLI input like `press --hold-ms 5` (holdMs min 0) acceptable instead of rejecting it here.
const MIN_DURATION_MS = 0;
const MAX_DURATION_MS = 10_000;
const MIN_PAUSE_MS = 0;
const MAX_PAUSE_MS = 10_000;

export type RunnerSequenceStepResult = {
  ok: boolean;
  kind: string;
  errorCode?: string;
  errorMessage?: string;
  errorHint?: string;
  gestureStartUptimeMs?: number;
  gestureEndUptimeMs?: number;
};

export type ParsedRunnerSequenceResult = {
  results: RunnerSequenceStepResult[];
  completedSteps: number;
  failedStepIndex?: number;
  sequenceOrientation?: RunnerSequenceOrientation;
};

function isSequenceableKind(kind: unknown): kind is SequenceableRunnerStepKind {
  return (
    typeof kind === 'string' && (SEQUENCEABLE_RUNNER_STEP_KINDS as readonly string[]).includes(kind)
  );
}

/** A sequence the daemon refuses before sending it: nothing reached the runner. */
function invalidSequence(message: string, details: Record<string, unknown>): AppError {
  return discloseDispatch(
    new AppError('INVALID_ARGS', message, {
      ...details,
      reason: RUNNER_ERROR_REASONS.sequenceInvalid.reason,
    }),
    'no',
  );
}

function invalidStep(index: number, kind: unknown, message: string): AppError {
  return invalidSequence(message, {
    stepIndex: index,
    kind: typeof kind === 'string' ? kind : undefined,
  });
}

/**
 * Validates an ordered list of sequence steps before sending, throwing AppError('INVALID_ARGS')
 * naming the offending step index and kind. The runner rejects the same kinds, missing coords, and
 * over-length lists with nothing executed; durations differ — the runner clamps durationMs into
 * 16..10000 rather than rejecting, so this validator only rejects non-finite/negative/too-high
 * durations and leaves the floor to the runner's clamp.
 */
export function validateRunnerSequenceSteps(steps: RunnerSequenceStep[]): void {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw invalidSequence('sequence requires at least one step', {
      stepCount: Array.isArray(steps) ? steps.length : 0,
    });
  }
  if (steps.length > MAX_RUNNER_SEQUENCE_STEPS) {
    throw invalidSequence(
      `sequence accepts at most ${MAX_RUNNER_SEQUENCE_STEPS} steps, received ${steps.length}`,
      { stepCount: steps.length, maxSteps: MAX_RUNNER_SEQUENCE_STEPS },
    );
  }
  steps.forEach((step, index) => validateRunnerSequenceStep(step, index));
}

function validateRunnerSequenceStep(step: RunnerSequenceStep, index: number): void {
  if (!isSequenceableKind(step.kind)) {
    throw invalidStep(
      index,
      step.kind,
      `sequence step ${index} has unsupported kind "${String(step.kind)}"; allowed: ${SEQUENCEABLE_RUNNER_STEP_KINDS.join(', ')}`,
    );
  }
  if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) {
    throw invalidStep(
      index,
      step.kind,
      `sequence step ${index} (${step.kind}) requires finite x and y`,
    );
  }
  if (step.durationMs !== undefined) {
    assertInRange(
      step.durationMs,
      MIN_DURATION_MS,
      MAX_DURATION_MS,
      index,
      step.kind,
      'durationMs',
    );
  }
  if (step.pauseMs !== undefined) {
    assertInRange(step.pauseMs, MIN_PAUSE_MS, MAX_PAUSE_MS, index, step.kind, 'pauseMs');
  }
}

function assertInRange(
  value: number,
  min: number,
  max: number,
  index: number,
  kind: string,
  field: string,
): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw invalidStep(
      index,
      kind,
      `sequence step ${index} (${kind}) ${field} must be between ${min} and ${max}`,
    );
  }
}

export function buildRunnerSequenceCommand(
  steps: RunnerSequenceStep[],
  appBundleId?: string,
): RunnerCommand {
  validateRunnerSequenceSteps(steps);
  return { command: 'sequence', steps, appBundleId };
}

/**
 * Single interpretation point for a `sequence` runner response. The runner returns
 * ok:true even when a step failed (step failure is data, so the tracked unit completed
 * and its results are retained for lost-response recovery). This maps a present
 * failedStepIndex into a deterministic AppError keyed off the failing step's errorCode,
 * naming the step index and kind, with completedSteps + per-step results in details.
 *
 * Any future caller issuing `sequence` MUST route the response through here, or step
 * failures will be silently ignored.
 */
export function parseRunnerSequenceResult(
  data: Record<string, unknown>,
): ParsedRunnerSequenceResult {
  const results = readSequenceResults(data.sequenceResults);
  const completedSteps =
    typeof data.completedSteps === 'number' && Number.isFinite(data.completedSteps)
      ? data.completedSteps
      : results.filter((result) => result.ok).length;
  const detectedFailedStepIndex = results.findIndex((result) => !result.ok);
  const failedStepIndex =
    typeof data.failedStepIndex === 'number' && Number.isFinite(data.failedStepIndex)
      ? data.failedStepIndex
      : detectedFailedStepIndex >= 0
        ? detectedFailedStepIndex
        : undefined;

  if (failedStepIndex !== undefined) {
    throw buildSequenceStepError(results, completedSteps, failedStepIndex);
  }

  const orientation = data.sequenceOrientation;
  return {
    results,
    completedSteps,
    failedStepIndex,
    ...(orientation === 1 || orientation === 2 || orientation === 3 || orientation === 4
      ? { sequenceOrientation: orientation }
      : {}),
  };
}

function buildSequenceStepError(
  results: RunnerSequenceStepResult[],
  completedSteps: number,
  failedStepIndex: number,
): AppError {
  const failed = results[failedStepIndex];
  const kind = failed?.kind ?? 'step';
  const message = failed?.errorMessage ?? `sequence step ${failedStepIndex} (${kind}) failed`;
  // A step code the runner keeps off the wire (such as SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN) reads as
  // it does on a standalone command: COMMAND_FAILED with its runner code, reason, and dispatch.
  // `runApplePressSeries` turns it into `unknown` once an earlier step ran.
  const stepCode = toAppErrorCode(failed?.errorCode);
  const classification = classifyRunnerReportedError(failed?.errorCode);
  const diagnosticOnly = classification.code !== stepCode;
  return new AppError(diagnosticOnly ? classification.code : stepCode, message, {
    ...(diagnosticOnly
      ? {
          runnerErrorCode: failed?.errorCode,
          ...(classification.details.reason === undefined
            ? {}
            : { reason: classification.details.reason }),
        }
      : {}),
    // Only a step code that classifies a dispatch publishes one; a plain refusal or a code-less step
    // leaves it unset, as a sequence failure always did.
    ...(sequenceStepClassifiesDispatch(failed?.errorCode)
      ? { dispatched: classification.details.dispatched }
      : {}),
    failedStepIndex,
    failedStepKind: kind,
    completedSteps,
    sequenceResults: results,
    hint:
      failed?.errorHint ??
      'Run snapshot -i to inspect the current UI, then continue from the observed state.',
  });
}

function sequenceStepClassifiesDispatch(code: string | undefined): boolean {
  if (code === undefined) return false;
  // The outcome-unknown gesture code classifies on its own, exactly as it does on a standalone
  // command, even though its row keeps the `unknown` wire verdict.
  if (code === SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN_RUNNER_CODE) return true;
  const row = runnerErrorCodeRow(code);
  return row !== undefined && row.dispatched !== 'unknown';
}

function readSequenceResults(value: unknown): RunnerSequenceStepResult[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    return {
      ok: record.ok === true,
      kind: typeof record.kind === 'string' ? record.kind : 'unknown',
      errorCode: typeof record.errorCode === 'string' ? record.errorCode : undefined,
      errorMessage: typeof record.errorMessage === 'string' ? record.errorMessage : undefined,
      errorHint: typeof record.errorHint === 'string' ? record.errorHint : undefined,
      gestureStartUptimeMs:
        typeof record.gestureStartUptimeMs === 'number' ? record.gestureStartUptimeMs : undefined,
      gestureEndUptimeMs:
        typeof record.gestureEndUptimeMs === 'number' ? record.gestureEndUptimeMs : undefined,
    };
  });
}
