package com.callstack.agentdevice.snapshothelper;

/**
 * The framework refused one event of a touch plan: {@code UiAutomation.injectInputEvent} returned
 * false. A false return alone establishes neither why, nor whether an earlier contact of the plan
 * changed the screen. The plan stops at the refusal and is never replayed: the injection of
 * earlier events returned true. The refusal carries how far the plan had reached, so the host can
 * publish the dispatch evidence beside the reason instead of reading prose.
 */
final class InputInjectionRefused extends IllegalStateException {
  /** Events of this plan whose injection returned true before the refusal. */
  final int injectedEvents;

  /** MotionEvent action of the refused event, named the way the helper names it on the wire. */
  final String refusedEvent;

  InputInjectionRefused(int injectedEvents, String refusedEvent) {
    super("injectInputEvent returned false");
    this.injectedEvents = injectedEvents;
    this.refusedEvent = refusedEvent;
  }
}
