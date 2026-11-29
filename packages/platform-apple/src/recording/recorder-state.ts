import type { IosUsbCaptureFallbackReason } from '@agent-device/contracts/screen-recording-runtime-host';

/** The recorders an Apple recording can run: `simctl recordVideo`, USB screen capture, or the runner. */
export type AppleRecorder = 'simctl' | 'usb-capture' | 'runner';

/**
 * The lifecycle of the recorder behind one Apple recording. A recording changes recorder only from
 * `starting` USB capture, before its first frame, and only to the runner. The reason stays on every
 * later state, so the result reports it. After the first frame a recorder failure is `failed`.
 */
export type AppleRecorderState =
  | Readonly<{ phase: 'selecting' }>
  | Readonly<{
      phase: 'starting' | 'recording' | 'stopping' | 'stopped';
      recorder: AppleRecorder;
      fallbackReason?: IosUsbCaptureFallbackReason;
    }>
  | Readonly<{
      phase: 'failed';
      recorder: AppleRecorder;
      fallbackReason?: IosUsbCaptureFallbackReason;
      failure: string;
    }>;

export type AppleRecorderEvent =
  | Readonly<{ type: 'select'; recorder: AppleRecorder }>
  | Readonly<{ type: 'fall-back'; reason: IosUsbCaptureFallbackReason }>
  | Readonly<{ type: 'first-frame' }>
  | Readonly<{ type: 'stop' }>
  | Readonly<{ type: 'stopped' }>
  | Readonly<{ type: 'fail'; failure: string }>;

type Transitions = {
  [Type in AppleRecorderEvent['type']]: (
    state: AppleRecorderState,
    event: Extract<AppleRecorderEvent, { type: Type }>,
  ) => AppleRecorderState | undefined;
};

/** Each event answers the next state, or `undefined` when the current state does not allow it. */
const TRANSITIONS: Transitions = {
  select: (state, event) =>
    state.phase === 'selecting' ? { phase: 'starting', recorder: event.recorder } : undefined,
  'fall-back': (state, event) =>
    state.phase === 'starting' && state.recorder === 'usb-capture'
      ? { phase: 'starting', recorder: 'runner', fallbackReason: event.reason }
      : undefined,
  'first-frame': (state) =>
    state.phase === 'starting' ? { ...state, phase: 'recording' } : undefined,
  // A retried `record stop` drives the stop again and reads the same settled recorder.
  stop: (state) => {
    if (state.phase === 'recording') return { ...state, phase: 'stopping' };
    return state.phase === 'stopping' || state.phase === 'stopped' || state.phase === 'failed'
      ? state
      : undefined;
  },
  stopped: (state) => (state.phase === 'stopping' ? { ...state, phase: 'stopped' } : undefined),
  fail: (state, event) =>
    state.phase === 'starting' || state.phase === 'recording' || state.phase === 'stopping'
      ? { ...state, phase: 'failed', failure: event.failure }
      : undefined,
};

/** Applies one event, or throws when the event is not allowed in the current state. */
export function nextAppleRecorderState(
  state: AppleRecorderState,
  event: AppleRecorderEvent,
): AppleRecorderState {
  const apply = TRANSITIONS[event.type] as (
    state: AppleRecorderState,
    event: AppleRecorderEvent,
  ) => AppleRecorderState | undefined;
  const next = apply(state, event);
  if (next === undefined) {
    throw new Error(`Apple recorder cannot apply ${event.type} in ${describe(state)}`);
  }
  return next;
}

function describe(state: AppleRecorderState): string {
  return state.phase === 'selecting' ? 'selecting' : `${state.phase}(${state.recorder})`;
}

/** One recording's recorder state, owned by the code that starts and stops that recorder. */
export class AppleRecorderLifecycle {
  #state: AppleRecorderState = { phase: 'selecting' };

  get state(): AppleRecorderState {
    return this.#state;
  }

  apply(event: AppleRecorderEvent): AppleRecorderState {
    this.#state = nextAppleRecorderState(this.#state, event);
    return this.#state;
  }
}
