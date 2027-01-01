import type { ALERT_REFUSAL_REASONS } from '@agent-device/contracts/alert-contract';
import type { AppErrorCode, DispatchDisclosure, ReasonTable } from '@agent-device/kernel/errors';

/**
 * Each row defines how the host handles one runner error code.
 * `pnpm generate:runner-error-codes` writes the Swift `RunnerWireErrorCode` enum from the keys.
 * The `runner-error-codes` gate rejects stale output.
 * - `dispatched`: what the reply proves about reaching the device — refusals answer before the
 *   command runs (selector refusals included; `INVALID_ARGS` comes only from request decoding,
 *   ahead of any gesture); every other code, and a reply without one, is `unknown`.
 * - `reason`: the `details.reason` a consumer acts on instead of `details.runnerErrorCode`; the
 *   contract derives its reason union from the rows.
 * - `diagnosticOnly`: the code classifies a failure without renaming it on the wire — it stays
 *   `COMMAND_FAILED` unless `wireCode` names the family code the caller already reads (the
 *   keyboard and hardware refusals stay `UNSUPPORTED_OPERATION`) — and survives as
 *   `details.runnerErrorCode`, which family policy reads (`RUNNER_BUSY` retriable contention,
 *   `ALERT_NOT_FOUND`, the scroll keyboard refusal, retriable `APP_NOT_RUNNING`).
 */
export type RunnerErrorCodeRow = Readonly<{
  dispatched: DispatchDisclosure;
  reason?: string;
  diagnosticOnly?: Readonly<{
    retriable?: boolean;
    wireCode?: AppErrorCode;
  }>;
}>;

/**
 * The `details.reason` values the host publishes for Apple runner failures: the reasons the rows of
 * {@link RUNNER_ERROR_CODES} map runner codes to (the runner itself writes no reason), and the
 * refusals the host raises before or around a runner exchange.
 */
export const RUNNER_ERROR_REASONS = {
  // The runner was still busy with an earlier command and refused this one; retry it.
  runnerBusy: { reason: 'runner_busy' },
  // The command's work on the app's main thread did not finish in time, so it may have run.
  mainThreadTimeout: { reason: 'runner_main_thread_timeout' },
  // A coordinate `fill` point identified no text input, so nothing was tapped or typed.
  noTextInputAtPoint: { reason: 'no_text_input_at_point', commands: ['fill'] },
  // The runner could not tell whether a coordinate `fill` point holds a text input; nothing was tapped.
  textInputProbeUnavailable: { reason: 'text_input_probe_unavailable', commands: ['fill'] },
  // The runner refused the gesture before its events reached XCTest, so nothing was sent.
  synthesizedGestureNotDispatched: { reason: 'synthesized_gesture_not_dispatched' },
  // The gesture failed after its events reached XCTest, so it may have run.
  synthesizedGestureOutcomeUnknown: { reason: 'synthesized_gesture_outcome_unknown' },
  // No alert button matched `alert accept|dismiss`: no English label ranked, no enabled button
  // carried the `--label` text, or the alert changed before the tap. Nothing was tapped.
  alertButtonNotFound: { reason: 'alert_button_not_found', commands: ['alert'] },
  // Several enabled alert buttons ranked equally, or carried the `--label` text. Nothing was tapped.
  alertButtonAmbiguous: { reason: 'alert_button_ambiguous', commands: ['alert'] },
  // The back swipe ran and left the app's screen unchanged.
  backSwipeNoChange: { reason: 'back_swipe_no_change', commands: ['back'] },
  // The back swipe ran, but the screen was already changing or could not be sampled afterwards.
  backSwipeUnverified: { reason: 'back_swipe_unverified', commands: ['back'] },
  // The back swipe was refused before it reached the device.
  backSwipeNotDispatched: { reason: 'back_swipe_not_dispatched', commands: ['back'] },
  // The runner could not verify that the session app was full screen without a system prompt.
  voiceOverAppNotForeground: { reason: 'voiceover_app_not_foreground', commands: ['voiceover'] },
  // A Return on the focused input could not be confirmed; a tap on the field may have landed.
  keyboardReturnUnavailable: { reason: 'keyboard_return_unavailable' },
  // XCTest could not confirm whether a hardware key reached the app.
  keyboardPressUnverified: { reason: 'keyboard_press_unverified', commands: ['keyboard'] },
  // The runner could not confirm the app was in front with no blocking system prompt.
  keyboardPressAppUnavailable: { reason: 'keyboard_press_app_unavailable', commands: ['keyboard'] },
  // The target has no such hardware control, such as an Action Button, so nothing was pressed.
  hardwareControlUnavailable: { reason: 'hardware_control_unavailable' },
  // On macOS, the app's accessibility tree exposes no in-app back control.
  inAppBackControlUnavailable: { reason: 'in_app_back_control_unavailable', commands: ['back'] },
  // Apple's audit failed while a system alert covered the app; answer the alert, then retry.
  nativeAuditBlockedByAlert: { reason: 'native_audit_blocked_by_alert', commands: ['audit'] },
  // The runner build does not require a listener token; rebuild it with this agent-device version.
  tokenUnsupported: { reason: 'runner_token_unsupported' },
  // The daemon refused a runner action sequence before sending it, so nothing reached the device.
  sequenceInvalid: { reason: 'runner_sequence_invalid' },
  // Another request took over the Apple runner session before this command was sent.
  sessionOwnershipChanged: { reason: 'runner_session_ownership_changed' },
} as const satisfies ReasonTable<'apple runner'>;

export const RUNNER_ERROR_CODES = {
  INVALID_ARGS: { dispatched: 'no' },
  ELEMENT_NOT_FOUND: { dispatched: 'no' },
  ELEMENT_OFFSCREEN: { dispatched: 'no' },
  AMBIGUOUS_MATCH: { dispatched: 'no' },
  OBSERVATION_UNAVAILABLE: { dispatched: 'no' },
  // Transient by construction (#1105) — past the wedge threshold the runner escalates to
  // RUNNER_WEDGED — so every host path publishes this refusal as retriable.
  RUNNER_BUSY: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.runnerBusy.reason,
    diagnosticOnly: { retriable: true },
  },
  RUNNER_WEDGED: { dispatched: 'no' },
  // A repeat of a `commandId` the runner already finished, when that command keeps no response body
  // to replay. Nothing ran for the repeat, but only the runner knows whether an earlier send of that
  // id reached the device, so the disclosure stays `unknown`.
  COMMAND_ALREADY_FINISHED: { dispatched: 'unknown' },
  // A read whose session app is not running: no runner read launches the app (a bare launch would
  // drop a pending launch's payload), so the runner refuses the read-only command. The refusal
  // describes one poll, so it is retriable for a `wait` while the transport never resends it.
  APP_NOT_RUNNING: { dispatched: 'no', diagnosticOnly: { retriable: true } },
  MAIN_THREAD_TIMEOUT: {
    // This is the answer the stalling command itself gives: its main-thread work was abandoned and the
    // thread is now occupied (#2552), so the command may have run. Unlike RUNNER_BUSY, the fast refusal
    // of a later command, this is the only typed signal available before any refusal happens. It is not
    // retriable: the wait already elapsed and an immediate retry would only meet RUNNER_BUSY.
    dispatched: 'unknown',
    reason: RUNNER_ERROR_REASONS.mainThreadTimeout.reason,
    diagnosticOnly: {},
  },
  SCROLL_KEYBOARD_OCCLUDES_SURFACE: { dispatched: 'no', diagnosticOnly: {} },
  ALERT_NOT_FOUND: { dispatched: 'no', diagnosticOnly: {} },
  // The XCUITest runner refused an `accept` or `dismiss` because no button on the alert fits the
  // action: no English label ranks for it, or no enabled button carries the `--label` text. Tapping
  // anything else could answer an affirmative (#3627). The refusal is made in the button choice,
  // before any activation.
  ALERT_BUTTON_NOT_FOUND: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.alertButtonNotFound.reason,
  },
  // The button choice found several buttons of equal rank, or several carrying the `--label` text,
  // and refused before any activation.
  ALERT_BUTTON_AMBIGUOUS: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.alertButtonAmbiguous.reason,
  },
  // The current alert does not match the launch confirmation.
  ALERT_NOT_LAUNCH_CONFIRMATION: { dispatched: 'no' },
  // The read failed, timed out or found no actionable controls. The alert may still be present.
  ALERT_UNRESOLVED: { dispatched: 'no' },
  // Before dispatch the deadline expired, the alert became unreadable or activation was unsupported.
  ALERT_NOT_ACTIVATED: { dispatched: 'no' },
  // After dispatch a timeout or unreadable alert leaves the outcome unknown.
  // Both wire codes share the Android prompt confirmation reason (#6131).
  ALERT_DEADLINE_EXCEEDED: {
    dispatched: 'unknown',
    reason: 'alert-window-expired' satisfies typeof ALERT_REFUSAL_REASONS.windowExpired.reason,
  },
  ALERT_CONFIRMATION_UNAVAILABLE: {
    dispatched: 'unknown',
    reason: 'alert-window-expired' satisfies typeof ALERT_REFUSAL_REASONS.windowExpired.reason,
  },
  // A coordinate `fill` whose point identified no text input (#1721). The synthesized first-responder
  // replacement this route would otherwise take has no element, so its clear and its typed text reach
  // whichever field already holds focus. The refusal answers before the focus tap.
  NO_TEXT_INPUT_AT_POINT: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.noTextInputAtPoint.reason,
  },
  // A coordinate `fill` whose pre-tap input lookup could not answer on the degraded channel. Like
  // NO_TEXT_INPUT_AT_POINT it answers before the focus tap, and it is not a claim that the point has
  // no input — only that the runner could not tell.
  TEXT_INPUT_PROBE_UNAVAILABLE: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.textInputProbeUnavailable.reason,
  },
  // Refused before the gesture's events reached XCTest, so the command sent nothing.
  SYNTHESIZED_GESTURE_NOT_DISPATCHED: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.synthesizedGestureNotDispatched.reason,
    diagnosticOnly: {},
  },
  // Failed after the gesture's events reached XCTest, so it may have run.
  SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN: {
    dispatched: 'unknown',
    reason: RUNNER_ERROR_REASONS.synthesizedGestureOutcomeUnknown.reason,
    diagnosticOnly: {},
  },
  // The swipe ran and left the app's screen unchanged.
  BACK_SWIPE_NO_CHANGE: {
    dispatched: 'unknown',
    reason: RUNNER_ERROR_REASONS.backSwipeNoChange.reason,
    diagnosticOnly: {},
  },
  // The swipe ran, but the screen kept changing on its own beforehand or could not be sampled after.
  BACK_SWIPE_UNVERIFIED: {
    dispatched: 'unknown',
    reason: RUNNER_ERROR_REASONS.backSwipeUnverified.reason,
    diagnosticOnly: {},
  },
  BACK_SWIPE_NOT_DISPATCHED: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.backSwipeNotDispatched.reason,
    diagnosticOnly: {},
  },
  VOICEOVER_APP_NOT_FOREGROUND: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.voiceOverAppNotForeground.reason,
    diagnosticOnly: {},
  },
  // The Apple runner left the visible keyboard alone: it exposes no dismiss key, and a background tap
  // is never attempted, so the refusal proves nothing was pressed.
  KEYBOARD_DISMISS_UNAVAILABLE: {
    dispatched: 'no',
    reason: 'keyboard_dismiss_unavailable',
    diagnosticOnly: { wireCode: 'UNSUPPORTED_OPERATION' },
  },
  // A Return attempt on the focused input could not be confirmed. The row keeps `unknown`: the
  // sole-text-field route taps the field before typing the return, so a refusal can follow a tap that
  // landed.
  KEYBOARD_RETURN_UNAVAILABLE: {
    dispatched: 'unknown',
    reason: RUNNER_ERROR_REASONS.keyboardReturnUnavailable.reason,
    diagnosticOnly: { wireCode: 'UNSUPPORTED_OPERATION' },
  },
  KEYBOARD_PRESS_UNVERIFIED: {
    dispatched: 'unknown',
    reason: RUNNER_ERROR_REASONS.keyboardPressUnverified.reason,
    diagnosticOnly: {},
  },
  KEYBOARD_PRESS_APP_UNAVAILABLE: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.keyboardPressAppUnavailable.reason,
    diagnosticOnly: {},
  },
  // A press of a hardware or Siri Remote control this target cannot perform. Today that is the Action
  // Button on an iPhone or iPad model without one: the daemon admits `action-button` for every iPhone
  // and iPad and lets the runner answer whether the hardware is there. A volume key on a simulator and
  // a remote button off tvOS are refused by runtime admission before the runner is reached, so those
  // refusals carry `unsupported-device-kind` and `unsupported-platform-leaf`. The press helper answers
  // false before pressing anything, so the reply proves nothing was sent. One code covers the family
  // because the recovery is one question — does this target have that control — and the message names
  // the control.
  HARDWARE_CONTROL_UNAVAILABLE: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.hardwareControlUnavailable.reason,
    diagnosticOnly: { wireCode: 'UNSUPPORTED_OPERATION' },
  },
  // The two `lock-screen` outcomes the iOS runner reports after its dispatch, so either may have
  // changed the screen. The reasons are the spellings LOCK_SCREEN_REASONS declares in
  // contracts/device-rotation.ts, which the Android owner raises too; a literal keeps that module
  // out of this one's eager closure, as KEYBOARD_DISMISS_UNAVAILABLE does for its reason.
  // SpringBoard still reports the previous lock state after the lock button or the unlock swipe.
  LOCK_SCREEN_UNVERIFIED: {
    dispatched: 'unknown',
    reason: 'lock-screen-unverified',
    diagnosticOnly: {},
  },
  // The unlock swipe raised a passcode prompt. The runner typed nothing, so the screen stays locked.
  LOCK_SCREEN_SECURE: {
    dispatched: 'unknown',
    reason: 'lock-screen-secure',
    diagnosticOnly: { wireCode: 'UNSUPPORTED_OPERATION' },
  },
  // macOS `back` where the app's tree exposes no in-app back control. That refusal answered with no
  // code at all before, which left the caller reading prose, and the host read the reply as
  // `COMMAND_FAILED`. There is no wire-code override on purpose: the `UNSUPPORTED_OPERATION` family is
  // the wrong home for it and this row must not move the command to a code its callers never saw.
  IN_APP_BACK_CONTROL_UNAVAILABLE: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.inAppBackControlUnavailable.reason,
    diagnosticOnly: {},
  },
  // `audit` asked a runner that cannot run Apple's audit for it: an OS older than iOS 17, or a
  // platform other than iOS. The host reads the code and answers with the heuristic findings alone,
  // so the row publishes no reason. It keeps `unknown`, the disclosure it had before the table.
  NATIVE_AUDIT_UNAVAILABLE: {
    dispatched: 'unknown',
    diagnosticOnly: { wireCode: 'UNSUPPORTED_OPERATION' },
  },
  // Apple's audit failed while a system alert covered the app. The runner names the alert and its
  // hint tells the caller to answer it. The audit types the runner requests change nothing in the
  // app, so the reply proves no effect reached it.
  NATIVE_AUDIT_BLOCKED_BY_ALERT: {
    dispatched: 'no',
    reason: RUNNER_ERROR_REASONS.nativeAuditBlockedByAlert.reason,
    diagnosticOnly: {},
  },
  // The four runner codes meaning "this capture did not happen" (#2728), covering the display, the
  // image, and the panel. The runner emits them from every consumer of its one screen-capture helper —
  // the `screenshot` command's fallback, `record start`'s required first frame, and an optional visual
  // check such as the `back` fallback's before/after sample. A required capture fails closed on them
  // rather than falling back to a screen nobody is on, and an optional one reports the refusal as an
  // unknown. Only the `screenshot` route reads the family for its own simctl-to-runner decision.
  // No window resolved, so no display could be named.
  APP_SCREEN_WINDOW_UNRESOLVED: { dispatched: 'no', diagnosticOnly: {} },
  // The resolved window named no display, the window list could not be read or placed, or the
  // lit-panel walk found no window and recorded an XCTest issue.
  APP_SCREEN_UNRESOLVED: { dispatched: 'no', diagnosticOnly: {} },
  // The resolved display handed back an image it could not encode upright.
  APP_SCREEN_CAPTURE_UNRENDERABLE: { dispatched: 'no', diagnosticOnly: {} },
  // On a foldable, every window of the target app is on the dark panel.
  APP_SCREEN_OFF_LIT_PANEL: { dispatched: 'no', diagnosticOnly: {} },
} as const satisfies Record<string, RunnerErrorCodeRow>;

/**
 * A code with a row in {@link RUNNER_ERROR_CODES}. The code constants are typed with it, so a
 * constant naming no row fails to compile. Runner codes the host passes through unclassified get
 * no row here; {@link RUNNER_PASS_THROUGH_CODES} declares them.
 */
export type RunnerTableErrorCode = keyof typeof RUNNER_ERROR_CODES;

/**
 * The runner codes the host does not classify: they get no row of {@link RUNNER_ERROR_CODES}, so
 * `classifyRunnerReportedError` hands each one to `toAppErrorCode`, which publishes it
 * verbatim as the command's own `AppError.code`. No host policy reads them: no reason, no
 * retriable flag, no dispatch disclosure beyond the generic one. The list exists so that
 * `pnpm generate:runner-error-codes` can write the Swift `RunnerPassThroughErrorCode` enum the
 * emitters use. A code the host learns to branch on moves to a table row.
 */
export const RUNNER_PASS_THROUGH_CODES = [
  'TEXT_ENTRY_MISMATCH', // `fill` read-back found different text than it typed
  'TEXT_INPUT_NOT_FOCUSED',
  'TEXT_INPUT_SYNTHESIS_UNAVAILABLE',
  'TEXT_INPUT_COMMIT_NOT_OBSERVED',
  'TEXT_INPUT_CLEAR_NOT_OBSERVED',
  'TEXT_INPUT_SYNTHESIS_BUDGET_EXCEEDED',
  'XCTEST_RECORDED_FAILURE', // the failure was recorded by XCTest itself
  'IOS_TREE_CAPTURE_TIMEOUT',
  'IOS_AX_SNAPSHOT_FAILED',
  'IOS_RAW_SNAPSHOT_TOO_LARGE',
  'IOS_SNAPSHOT_TOO_LARGE',
  'IOS_SNAPSHOT_PROJECTION_MISMATCH',
  'IOS_SNAPSHOT_PRESENTATION_FAILED',
] as const;
