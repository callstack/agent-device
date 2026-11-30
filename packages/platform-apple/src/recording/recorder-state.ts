import type { IosUsbCaptureFallbackReason } from '@agent-device/contracts/screen-recording-runtime-host';

/** The recorders an Apple recording can run: `simctl recordVideo`, USB screen capture, or the runner. */
type AppleRecorder = 'simctl' | 'usb-capture' | 'runner';

/**
 * The recorder behind one Apple recording. A recording changes recorder only from `starting` USB
 * capture, before its first frame, and only to the runner. The reason stays on the recording state,
 * so the result reports it.
 */
export type AppleRecorderState =
  | Readonly<{ phase: 'selecting' }>
  | Readonly<{
      phase: 'starting' | 'recording';
      recorder: AppleRecorder;
      fallbackReason?: IosUsbCaptureFallbackReason;
    }>;

export type AppleRecorderEvent =
  | Readonly<{ type: 'select'; recorder: AppleRecorder }>
  | Readonly<{ type: 'fall-back'; reason: IosUsbCaptureFallbackReason }>
  | Readonly<{ type: 'first-frame' }>;

/** Applies one event, or throws when the event is not allowed in the current state. */
export function nextAppleRecorderState(
  state: AppleRecorderState,
  event: AppleRecorderEvent,
): AppleRecorderState {
  if (event.type === 'select' && state.phase === 'selecting') {
    return { phase: 'starting', recorder: event.recorder };
  }
  if (state.phase === 'starting') {
    if (event.type === 'first-frame') return { ...state, phase: 'recording' };
    if (event.type === 'fall-back' && state.recorder === 'usb-capture') {
      return { phase: 'starting', recorder: 'runner', fallbackReason: event.reason };
    }
  }
  const current = state.phase === 'selecting' ? 'selecting' : `${state.phase}(${state.recorder})`;
  throw new Error(`Apple recorder cannot apply ${event.type} in ${current}`);
}

/** One recording's recorder state, owned by the code that starts that recorder. */
export class AppleRecorderLifecycle {
  #state: AppleRecorderState = { phase: 'selecting' };

  apply(event: AppleRecorderEvent): AppleRecorderState {
    this.#state = nextAppleRecorderState(this.#state, event);
    return this.#state;
  }
}
