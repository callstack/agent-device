/**
 * The typed refusal of a helper gesture's input injection (#5702). The helper throws its own
 * `InputInjectionRefused` when `UiAutomation.injectInputEvent` returns false, and publishes the
 * refusal as a structured `errorType` beside the refused event and the count of events dispatched
 * before it. The host classifies on that value and never on the message: prose that merely reads
 * like a refusal is not one, and a reworded helper message cannot lose the reason.
 */
import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import { readInstrumentationResultNumber } from './instrumentation-helper.ts';

/** The helper's own exception class for a refused injection, emitted as the structured `errorType`. */
const HELPER_INJECTION_REFUSED_ERROR_TYPE =
  'com.callstack.agentdevice.snapshothelper.InputInjectionRefused';

/** Why a touch helper gesture refuses with a dispatch verdict of its own. */
const ANDROID_TOUCH_INJECTION_REASONS = {
  // Android's input dispatcher refused one event of a touch gesture: no window could receive it,
  // commonly because the gesture's own earlier contact opened a new window over the old one.
  injectionRefused: {
    reason: 'android-touch-injection-refused',
    commands: ['click', 'longpress', 'scroll', 'swipe', 'gesture'],
  },
} as const satisfies ReasonTable<'press'>;

export type AndroidTouchInjectionRefusal = Readonly<{
  /** Events of the plan the dispatcher accepted before the refusal. */
  injectedEvents: number;
  /** MotionEvent action of the refused event, named the way the helper names it on the wire. */
  refusedEvent: string;
}>;

/**
 * The refusal a helper record names, if any: its structured `errorType` plus both evidence fields.
 * A record that names the refusal but lacks either field is not classified, so a half-written
 * frame stays the ordinary helper failure instead of a typed reason without its evidence.
 */
export function readAndroidTouchInjectionRefusal(
  record: Readonly<Record<string, string | undefined>>,
): AndroidTouchInjectionRefusal | undefined {
  if (record.errorType !== HELPER_INJECTION_REFUSED_ERROR_TYPE) return undefined;
  const injectedEvents = readInstrumentationResultNumber(record.injectedEvents);
  const refusedEvent = record.refusedEvent;
  if (injectedEvents === undefined || refusedEvent === undefined) return undefined;
  return { injectedEvents, refusedEvent };
}

/**
 * The failure a refused injection becomes: the reason beside the dispatch evidence, so the caller
 * sees both what the framework refused and how far the plan had already reached the device. The
 * verdict stays `unknown` even at a count of zero: the refused event never entered the dispatcher,
 * but the plan is not replayed and an earlier contact may already have changed the screen.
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
      } were dispatched`,
      {
        reason: ANDROID_TOUCH_INJECTION_REASONS.injectionRefused.reason,
        injectedEvents: refusal.injectedEvents,
        refusedEvent: refusal.refusedEvent,
        helper,
        hint: 'The framework dropped the event because no window could receive it; an earlier contact of the gesture may already have landed and changed the screen. The plan stops at the refusal and is never replayed: retry the intended action as its own command.',
      },
    ),
    'unknown',
  );
}
