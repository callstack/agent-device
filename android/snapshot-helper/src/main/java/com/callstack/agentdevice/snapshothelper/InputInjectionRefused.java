package com.callstack.agentdevice.snapshothelper;

/**
 * The framework refused one event of a touch plan: {@code UiAutomation.injectInputEvent} returned
 * false, so the event never entered the dispatcher. The plan stops at the refusal and is never
 * replayed: earlier events were dispatched and may already have changed the screen. The refusal
 * carries how far the plan had reached, so the host can publish the dispatch evidence beside the
 * reason instead of reading prose.
 */
final class InputInjectionRefused extends IllegalStateException {
  /** Events of this plan the dispatcher accepted before the refusal. */
  final int injectedEvents;

  /** MotionEvent action of the refused event, named the way the helper names it on the wire. */
  final String refusedEvent;

  InputInjectionRefused(int injectedEvents, String refusedEvent) {
    super("injectInputEvent returned false");
    this.injectedEvents = injectedEvents;
    this.refusedEvent = refusedEvent;
  }
}
