/**
 * The typed refusal of a helper gesture's input injection (#5702). The helper throws its own
 * `InputInjectionRefused` when `UiAutomation.injectInputEvent` returns false, and publishes the
 * refused event and the count of events whose injection returned true before the refusal. A false
 * return alone establishes neither why, nor whether an earlier contact changed the screen. The
 * host classifies on the structured `errorType` and never on the message: prose that merely reads
 * like a refusal is not one, and a reworded helper message cannot lose the reason.
 */
import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';

/** The helper's own exception class for a refused injection, emitted as the structured `errorType`. */
const HELPER_INJECTION_REFUSED_ERROR_TYPE =
  'com.callstack.agentdevice.snapshothelper.InputInjectionRefused';

/** Why a touch helper gesture refuses with a dispatch verdict of its own. */
const ANDROID_TOUCH_INJECTION_REASONS = {
  // Android refused to inject one event of a touch gesture; the false return alone does not
  // establish why, and the plan stops at the refusal instead of replaying it.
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
 * The count must be a nonnegative safe integer written as a nonempty decimal string and the event
 * nonblank; a record missing either stays the ordinary helper failure instead of a typed reason
 * without its evidence.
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
