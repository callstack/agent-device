package com.callstack.agentdevice.snapshothelper;

import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import java.io.IOException;

/**
 * Populates viewport/gesture results against an already-connected {@link UiAutomation}, for both
 * the one-shot instrumentation result and the persistent-session socket responses. The caller owns
 * connecting to UiAutomation and finishing/flushing the surrounding transport.
 */
final class TouchCommandHandler {
  private TouchCommandHandler() {}

  static void populateViewport(Bundle result, UiAutomation automation)
      throws InterruptedException {
    GestureViewportReader.Reading reading = GestureViewportReader.readReading(automation);
    result.putString("ok", "true");
    result.putString("kind", "viewport");
    putViewportMetadata(result, reading.application);
    putKeyboardMetadata(result, reading.inputMethod);
  }

  static void populateGesture(Bundle result, UiAutomation automation, String payloadBase64)
      throws Exception {
    long startedAtMs = System.currentTimeMillis();
    TouchPlan plan = TouchPlan.parseBase64(payloadBase64);
    int injectedEvents;
    try {
      injectedEvents = TouchPlanInjector.inject(automation, plan);
    } catch (InputInjectionRefused refusal) {
      // The one-shot record carries the refusal's evidence beside the error headers the caller
      // writes, so the host publishes the dispatch verdict without a second read.
      result.putString("injectedEvents", Integer.toString(refusal.injectedEvents));
      result.putString("refusedEvent", refusal.refusedEvent);
      throw refusal;
    }
    result.putString("ok", "true");
    result.putString("kind", plan.kind);
    result.putString("injectedEvents", Integer.toString(injectedEvents));
    result.putString("elapsedMs", Long.toString(System.currentTimeMillis() - startedAtMs));
  }

  static void writeSessionViewport(
      SessionResponseWriter.FrameSink sink, String requestId, UiAutomation automation)
      throws IOException {
    SessionResponseWriter.respondOnce(
        sink,
        () -> {
          Bundle result = SessionResponseWriter.sessionResponseBundle(requestId);
          populateViewport(result, automation);
          return SessionResponseWriter.encodeSessionResponse(result, new byte[0]);
        },
        error -> SessionResponseWriter.errorFrame(requestId, error));
  }

  static void writeSessionGesture(
      SessionResponseWriter.FrameSink sink,
      String requestId,
      String payloadBase64,
      UiAutomation automation)
      throws IOException {
    SessionResponseWriter.respondOnce(
        sink,
        () -> {
          Bundle result = SessionResponseWriter.sessionResponseBundle(requestId);
          populateGesture(result, automation, payloadBase64);
          return SessionResponseWriter.encodeSessionResponse(result, new byte[0]);
        },
        error -> gestureErrorFrame(requestId, error));
  }

  /**
   * The error frame of a failed gesture. A refused injection carries its evidence as headers: the
   * dispatched count and the refused event, so the host's dispatch verdict needs no other read.
   * Every other gesture failure keeps the plain frame.
   */
  static SessionResponseWriter.Frame gestureErrorFrame(String requestId, Throwable error) {
    if (error instanceof InputInjectionRefused) {
      InputInjectionRefused refusal = (InputInjectionRefused) error;
      return SessionResponseWriter.errorFrame(
          requestId,
          error,
          "injectedEvents",
          Integer.toString(refusal.injectedEvents),
          "refusedEvent",
          refusal.refusedEvent);
    }
    return SessionResponseWriter.errorFrame(requestId, error);
  }

  private static void putViewportMetadata(Bundle result, Rect viewport) {
    result.putString("x", Integer.toString(viewport.left));
    result.putString("y", Integer.toString(viewport.top));
    result.putString("width", Integer.toString(viewport.width()));
    result.putString("height", Integer.toString(viewport.height()));
  }

  /**
   * The input method window's screen bounds, reported only when one is on screen. An absent keyboard
   * is reported by absence: a keyboard this helper cannot see is not evidence that a surface is
   * blocked, so the caller must not read a zero frame as an occlusion.
   */
  private static void putKeyboardMetadata(Bundle result, Rect inputMethod) {
    if (inputMethod == null) return;
    result.putString("keyboardX", Integer.toString(inputMethod.left));
    result.putString("keyboardY", Integer.toString(inputMethod.top));
    result.putString("keyboardWidth", Integer.toString(inputMethod.width()));
    result.putString("keyboardHeight", Integer.toString(inputMethod.height()));
  }
}
