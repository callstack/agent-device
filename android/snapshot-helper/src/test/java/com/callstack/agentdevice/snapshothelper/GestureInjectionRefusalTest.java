package com.callstack.agentdevice.snapshothelper;

import android.view.MotionEvent;

/**
 * The typed refusal of a refused gesture injection (#5702): the refusal carries its dispatch
 * evidence, and both transports publish that evidence instead of bare prose.
 */
public final class GestureInjectionRefusalTest {
  private GestureInjectionRefusalTest() {}

  static void run() {
    refusalCarriesItsDispatchEvidence();
    refusedEventNamesMatchMotionActions();
    refusalFrameCarriesTheEvidenceHeaders();
    otherGestureFailuresCarryNoEvidenceHeaders();
  }

  private static void refusalCarriesItsDispatchEvidence() {
    InputInjectionRefused refusal = new InputInjectionRefused(2, "DOWN");
    if (refusal.injectedEvents != 2) {
      throw new AssertionError("Expected the dispatched count on the refusal: " + refusal.injectedEvents);
    }
    if (!"DOWN".equals(refusal.refusedEvent)) {
      throw new AssertionError("Expected the refused event on the refusal: " + refusal.refusedEvent);
    }
    if (!"injectInputEvent returned false".equals(refusal.getMessage())) {
      throw new AssertionError("Expected the framework fact as the message: " + refusal.getMessage());
    }
  }

  private static void refusedEventNamesMatchMotionActions() {
    assertName(MotionEvent.ACTION_DOWN, "DOWN");
    assertName(MotionEvent.ACTION_UP, "UP");
    assertName(MotionEvent.ACTION_MOVE, "MOVE");
    assertName(MotionEvent.ACTION_CANCEL, "CANCEL");
    assertName(MotionEvent.ACTION_POINTER_DOWN | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT),
        "POINTER_DOWN");
    assertName(MotionEvent.ACTION_POINTER_UP | (2 << MotionEvent.ACTION_POINTER_INDEX_SHIFT),
        "POINTER_UP");
    assertName(0x5f, "95");
  }

  private static void assertName(int action, String expected) {
    String actual = TouchPlanInjector.motionEventActionName(action);
    if (!expected.equals(actual)) {
      throw new AssertionError("Expected " + expected + " for action " + action + ", got " + actual);
    }
  }

  private static void refusalFrameCarriesTheEvidenceHeaders() {
    String frame = frameText(TouchCommandHandler.gestureErrorFrame(
        "g-1", new InputInjectionRefused(2, "DOWN")));
    expectHeaders(frame, "ok=false",
        "errorType=com.callstack.agentdevice.snapshothelper.InputInjectionRefused",
        "injectedEvents=2", "refusedEvent=DOWN", "requestId=g-1");
  }

  private static void otherGestureFailuresCarryNoEvidenceHeaders() {
    String frame = frameText(
        TouchCommandHandler.gestureErrorFrame("g-2", new IllegalStateException("plan failed")));
    expectHeaders(frame, "ok=false", "errorType=java.lang.IllegalStateException");
    if (frame.contains("injectedEvents=") || frame.contains("refusedEvent=")) {
      throw new AssertionError("An untyped gesture failure must not claim refusal evidence: " + frame);
    }
  }

  private static String frameText(SessionResponseWriter.Frame frame) {
    return new String(frame.head, java.nio.charset.StandardCharsets.UTF_8);
  }

  private static void expectHeaders(String frame, String... headers) {
    for (String header : headers) {
      if (!frame.contains(header + "\n")) {
        throw new AssertionError("Expected " + header + " in " + frame);
      }
    }
  }
}