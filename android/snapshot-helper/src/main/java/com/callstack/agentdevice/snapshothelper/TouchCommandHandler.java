package com.callstack.agentdevice.snapshothelper;

import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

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
    populateGesture(
        result::putString,
        TouchPlanInjector.uiAutomationPlatform(automation),
        TouchPlan.parseBase64(payloadBase64));
  }

  /** The gesture producer body: inject the plan, publish its headers, or the refusal's evidence. */
  static void populateGesture(
      EvidenceSink headers, TouchPlanInjector.Platform platform, TouchPlan plan) throws Exception {
    long startedAtMs = System.currentTimeMillis();
    int injectedEvents;
    try {
      injectedEvents = TouchPlanInjector.inject(plan, platform);
    } catch (InputInjectionRefused refusal) {
      writeRefusalEvidence(headers, refusal);
      throw refusal;
    }
    headers.put("ok", "true");
    headers.put("kind", plan.kind);
    headers.put("injectedEvents", Integer.toString(injectedEvents));
    headers.put("elapsedMs", Long.toString(System.currentTimeMillis() - startedAtMs));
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

  /** The sink a refusal's evidence lands in: a one-shot Bundle header or a session frame header. */
  interface EvidenceSink {
    void put(String key, String value);
  }

  /** Writes the refusal's evidence fields; both transports take their evidence from this writer. */
  static void writeRefusalEvidence(EvidenceSink sink, InputInjectionRefused refusal) {
    sink.put("injectedEvents", Integer.toString(refusal.injectedEvents));
    sink.put("refusedEvent", refusal.refusedEvent);
  }

  /** The error frame of a failed gesture: a refusal carries its evidence, another failure does not. */
  static SessionResponseWriter.Frame gestureErrorFrame(String requestId, Throwable error) {
    if (error instanceof InputInjectionRefused) {
      InputInjectionRefused refusal = (InputInjectionRefused) error;
      List<String> headers = new ArrayList<>();
      writeRefusalEvidence(
          (key, value) -> {
            headers.add(key);
            headers.add(value);
          },
          refusal);
      return SessionResponseWriter.errorFrame(requestId, error, headers.toArray(new String[0]));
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
