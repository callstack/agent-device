package com.callstack.agentdevice.snapshothelper;

import android.view.MotionEvent;
import java.util.ArrayList;
import java.util.List;

/**
 * The typed refusal of a refused gesture injection (#5702): the production double-tap sequence
 * stops at the refused event with the right evidence and never replays, and both transports
 * publish that evidence.
 */
public final class GestureInjectionRefusalTest {
  private GestureInjectionRefusalTest() {}

  private static final int CONTACT_MS = 40;
  private static final long GAP_MS = 75;

  static void run() {
    doubleTapStopsAtTheRefusedSecondDownWithoutReplay();
    doubleTapReportsItsFullSequenceOnSuccess();
    firstEventRefusalCarriesNoInjectedEvents();
    refusedUpAttemptsCleanupAndKeepsItsOwnRefusal();
    refusedSecondUpCarriesThreeEvents();
    refusalEvidenceFeedsTheSharedFieldsAndSessionFrame();
    populateGestureWritesRefusalEvidenceBeforeRethrowing();
  }

  private static void populateGestureWritesRefusalEvidenceBeforeRethrowing() {
    List<String> written = new ArrayList<>();
    TouchCommandHandler.EvidenceSink headers =
        (key, value) -> {
          written.add(key);
          written.add(value);
        };
    try {
      TouchCommandHandler.populateGesture(headers, new FakePlatform(2), doubleTapPlan());
      throw new AssertionError("Expected the refusal to reach the caller");
    } catch (InputInjectionRefused expected) {
      // The refusal under test; the evidence above is what this run must publish before it.
    } catch (Exception unexpected) {
      throw new AssertionError("Expected the refusal, got " + unexpected);
    }
    List<String> evidence = List.of("injectedEvents", "2", "refusedEvent", "DOWN");
    if (!written.equals(evidence)) {
      throw new AssertionError("Expected " + evidence + " before the rethrow, got " + written);
    }
  }

  private static void doubleTapStopsAtTheRefusedSecondDownWithoutReplay() {
    FakePlatform platform = new FakePlatform(2);
    assertRefusal(refusalOf(platform, doubleTapPlan()), 2, "DOWN");
    assertCalls(
        platform,
        new long[][] {
          {MotionEvent.ACTION_DOWN, 0, 0},
          {MotionEvent.ACTION_UP, 0, CONTACT_MS},
          {MotionEvent.ACTION_DOWN, CONTACT_MS + GAP_MS, CONTACT_MS + GAP_MS},
        },
        "the refused second DOWN is the last dispatch");
  }

  private static void doubleTapReportsItsFullSequenceOnSuccess() {
    FakePlatform platform = new FakePlatform(Integer.MAX_VALUE);
    assertInt(4, TouchPlanInjector.inject(doubleTapPlan(), platform), "injected");
    assertCalls(
        platform,
        new long[][] {
          {MotionEvent.ACTION_DOWN, 0, 0},
          {MotionEvent.ACTION_UP, 0, CONTACT_MS},
          {MotionEvent.ACTION_DOWN, CONTACT_MS + GAP_MS, CONTACT_MS + GAP_MS},
          {MotionEvent.ACTION_UP, CONTACT_MS + GAP_MS, 2 * CONTACT_MS + GAP_MS},
        },
        "the full double tap sequence");
  }

  private static void firstEventRefusalCarriesNoInjectedEvents() {
    FakePlatform platform = new FakePlatform(0);
    assertRefusal(refusalOf(platform, doubleTapPlan()), 0, "DOWN");
    assertCalls(
        platform, new long[][] {{MotionEvent.ACTION_DOWN, 0, 0}}, "a refused first event dispatches nothing else");
  }

  private static void refusedUpAttemptsCleanupAndKeepsItsOwnRefusal() {
    FakePlatform platform = new FakePlatform(1);
    assertRefusal(refusalOf(platform, doubleTapPlan()), 1, "UP");
    assertCalls(
        platform,
        new long[][] {
          {MotionEvent.ACTION_DOWN, 0, 0},
          {MotionEvent.ACTION_UP, 0, CONTACT_MS},
          {MotionEvent.ACTION_CANCEL, 0, CONTACT_MS},
        },
        "the refused UP is released by a best-effort cancel, which is itself refused and swallowed");
  }

  private static void refusedSecondUpCarriesThreeEvents() {
    FakePlatform platform = new FakePlatform(3);
    assertRefusal(refusalOf(platform, doubleTapPlan()), 3, "UP");
    assertInt(5, platform.calls.size(), "dispatches");
    assertCallAt(platform, 3, MotionEvent.ACTION_UP, CONTACT_MS + GAP_MS, 2 * CONTACT_MS + GAP_MS);
    assertCallAt(
        platform, 4, MotionEvent.ACTION_CANCEL, CONTACT_MS + GAP_MS, 2 * CONTACT_MS + GAP_MS);
  }

  private static void assertCallAt(
      FakePlatform platform, int index, int action, long downTime, long eventTime) {
    long[] call = platform.calls.get(index);
    if (call[0] != action || call[1] != downTime || call[2] != eventTime) {
      throw new AssertionError(
          "Expected dispatch "
              + index
              + " to be {"
              + action
              + ", "
              + downTime
              + ", "
              + eventTime
              + "}, got {"
              + call[0]
              + ", "
              + call[1]
              + ", "
              + call[2]
              + "}");
    }
  }

  private static void refusalEvidenceFeedsTheSharedFieldsAndSessionFrame() {
    InputInjectionRefused refusal = new InputInjectionRefused(2, "DOWN");
    List<String> written = new ArrayList<>();
    TouchCommandHandler.writeRefusalEvidence(
        (key, value) -> {
          written.add(key);
          written.add(value);
        },
        refusal);
    List<String> expected = List.of("injectedEvents", "2", "refusedEvent", "DOWN");
    if (!written.equals(expected)) {
      throw new AssertionError("Expected " + expected + " evidence, got " + written);
    }
    String frame = frameText(TouchCommandHandler.gestureErrorFrame("g-1", refusal));
    expectHeaders(
        frame,
        "ok=false",
        "errorType=com.callstack.agentdevice.snapshothelper.InputInjectionRefused",
        "injectedEvents=2",
        "refusedEvent=DOWN");
    String plain =
        frameText(TouchCommandHandler.gestureErrorFrame("g-2", new IllegalStateException("plan failed")));
    expectHeaders(plain, "ok=false", "errorType=java.lang.IllegalStateException");
    if (plain.contains("injectedEvents=") || plain.contains("refusedEvent=")) {
      throw new AssertionError("An untyped gesture failure must not claim refusal evidence: " + plain);
    }
  }

  private static InputInjectionRefused refusalOf(FakePlatform platform, TouchPlan plan) {
    try {
      TouchPlanInjector.inject(plan, platform);
      throw new AssertionError("Expected the refusal to reach the caller");
    } catch (InputInjectionRefused refusal) {
      return refusal;
    }
  }

  private static void assertRefusal(
      InputInjectionRefused refusal, int expectedCount, String expectedEvent) {
    assertInt(expectedCount, refusal.injectedEvents, "injectedEvents");
    if (!expectedEvent.equals(refusal.refusedEvent)) {
      throw new AssertionError(
          "Expected " + expectedEvent + " refused, got " + refusal.refusedEvent);
    }
  }

  private static TouchPlan doubleTapPlan() {
    return new TouchPlan(
        TouchPlan.DOUBLE_TAP,
        CONTACT_MS,
        new TouchPlan.PointerPath[] {
          new TouchPlan.PointerPath(
              new TouchPlan.PointerSample[] {
                new TouchPlan.PointerSample(0, 540f, 1200f),
                new TouchPlan.PointerSample(CONTACT_MS, 540f, 1200f),
              }),
        });
  }

  private static void assertInt(int expected, int actual, String label) {
    if (expected != actual) {
      throw new AssertionError("Expected " + label + " " + expected + ", got " + actual);
    }
  }

  /** Asserts the dispatched actions and times, in order: {action, downTime, eventTime}. */
  private static void assertCalls(FakePlatform platform, long[][] expected, String label) {
    if (platform.calls.size() != expected.length) {
      throw new AssertionError(
          "Expected " + expected.length + " dispatches for " + label + ", got " + platform.calls);
    }
    for (int index = 0; index < expected.length; index += 1) {
      long[] call = platform.calls.get(index);
      for (int field = 0; field < 3; field += 1) {
        if (call[field] != expected[index][field]) {
          throw new AssertionError(
              "Expected dispatch " + index + " field " + field + " " + expected[index][field]
                  + " for " + label + ", got " + platform.calls);
        }
      }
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

  /** A platform whose clock advances only through sleep and whose dispatches refuse from an index. */
  private static final class FakePlatform implements TouchPlanInjector.Platform {
    private static final int DOUBLE_TAP_TIMEOUT_MS = 300;

    final int refuseFromCallIndex;
    final List<long[]> calls = new ArrayList<>();
    private long now;

    FakePlatform(int refuseFromCallIndex) {
      this.refuseFromCallIndex = refuseFromCallIndex;
    }

    @Override
    public boolean dispatch(
        int action, long downTime, long eventTime, TouchPlanInjector.PointerState pointers,
        boolean waitForDispatch) {
      calls.add(new long[] {action, downTime, eventTime});
      return calls.size() - 1 < refuseFromCallIndex;
    }

    @Override
    public long now() {
      return now;
    }

    @Override
    public void sleep(long millis) {
      now += millis;
    }

    @Override
    public int doubleTapTimeoutMs() {
      return DOUBLE_TAP_TIMEOUT_MS;
    }
  }
}
