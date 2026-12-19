package com.callstack.agentdevice.snapshothelper;

import android.app.UiAutomation;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.ViewConfiguration;

/** Injects a validated touch plan through UiAutomation with real-time sample pacing. */
final class TouchPlanInjector {
  private static final long DOUBLE_TAP_GAP_MS = 75;

  private TouchPlanInjector() {}

  /**
   * The platform facts one injection run needs: dispatch an event, pace against the clock, and
   * the framework's double-tap window.
   */
  interface Platform {
    /** Injects one event; false when the framework refused it. */
    boolean dispatch(
        int action, long downTime, long eventTime, PointerState pointers, boolean waitForDispatch);

    long now();

    void sleep(long millis);

    int doubleTapTimeoutMs();
  }

  static int inject(UiAutomation automation, TouchPlan plan) {
    return inject(plan, uiAutomationPlatform(automation));
  }

  static int inject(TouchPlan plan, Platform platform) {
    if (TouchPlan.DOUBLE_TAP.equals(plan.kind)) return injectDoubleTap(plan, platform);
    long downTime = platform.now();
    long eventTime = downTime;
    PointerState active = pointerStateAt(plan, 0).firstN(1);
    int count = 0;
    try {
      for (PointerEventSchedule.Step step :
          PointerEventSchedule.create(plan.pointers.length, sampleOffsets(plan))) {
        active = pointerStateAt(plan, step.sampleIndex).firstN(step.pointerCount);
        eventTime = downTime + step.offsetMs;
        count = injectEvent(
            platform,
            motionEventAction(step.action, step.pointerCount),
            downTime,
            eventTime,
            active,
            step.waitForDispatch,
            count);
      }
      return count;
    } catch (RuntimeException error) {
      if (count > 0) injectCancel(platform, downTime, platform.now(), active, count);
      throw error;
    }
  }

  private static int injectDoubleTap(TouchPlan plan, Platform platform) {
    PointerState pointer = pointerStateAt(plan, 0);
    Tap first = injectTap(pointer, platform.now(), plan.durationMs, false, 0, platform);
    sleepUntil(platform, first.upTimeMs + DOUBLE_TAP_GAP_MS);
    long secondDown = platform.now();
    if (secondDown - first.upTimeMs > platform.doubleTapTimeoutMs()) {
      throw new IllegalStateException("The Android double tap window elapsed after the first tap");
    }
    // The second tap starts from the counts the first tap actually injected.
    return injectTap(pointer, secondDown, plan.durationMs, true, first.injectedEvents, platform)
        .injectedEvents;
  }

  /** One tap's contact end and the plan count after it. */
  private static final class Tap {
    final long upTimeMs;
    final int injectedEvents;

    Tap(long upTimeMs, int injectedEvents) {
      this.upTimeMs = upTimeMs;
      this.injectedEvents = injectedEvents;
    }
  }

  private static Tap injectTap(
      PointerState pointer, long downTime, int durationMs, boolean waitForDispatch,
      int injectedEvents, Platform platform) {
    int afterDown = injectEvent(
        platform, MotionEvent.ACTION_DOWN, downTime, downTime, pointer, false, injectedEvents);
    try {
      sleepUntil(platform, downTime + durationMs);
      long upTime = platform.now();
      injectEvent(
          platform,
          MotionEvent.ACTION_UP,
          downTime,
          upTime,
          pointer,
          waitForDispatch,
          afterDown);
      return new Tap(upTime, afterDown + 1);
    } catch (RuntimeException error) {
      injectCancel(platform, downTime, platform.now(), pointer, afterDown);
      throw error;
    }
  }

  private static long[] sampleOffsets(TouchPlan plan) {
    TouchPlan.PointerSample[] samples = plan.pointers[0].samples;
    long[] offsets = new long[samples.length];
    for (int index = 0; index < samples.length; index += 1) {
      offsets[index] = samples[index].offsetMs;
    }
    return offsets;
  }

  /** The changing contact of a pointer transition is the highest active index. */
  private static int motionEventAction(PointerEventSchedule.Action action, int pointerCount) {
    int changingIndex = (pointerCount - 1) << MotionEvent.ACTION_POINTER_INDEX_SHIFT;
    switch (action) {
      case DOWN:
        return MotionEvent.ACTION_DOWN;
      case POINTER_DOWN:
        return MotionEvent.ACTION_POINTER_DOWN | changingIndex;
      case MOVE:
        return MotionEvent.ACTION_MOVE;
      case POINTER_UP:
        return MotionEvent.ACTION_POINTER_UP | changingIndex;
      case UP:
        return MotionEvent.ACTION_UP;
      default:
        throw new IllegalArgumentException("Unsupported pointer event action: " + action);
    }
  }

  private static TouchPlanInjector.PointerState pointerStateAt(TouchPlan plan, int sampleIndex) {
    int pointerCount = plan.pointers.length;
    float[] x = new float[pointerCount];
    float[] y = new float[pointerCount];
    for (int index = 0; index < pointerCount; index += 1) {
      TouchPlan.PointerSample sample = plan.pointers[index].samples[sampleIndex];
      x[index] = sample.x;
      y[index] = sample.y;
    }
    return new PointerState(x, y);
  }

  /** Injects one event and returns the plan's count after it; a refusal stops the plan un-retried. */
  private static int injectEvent(
      Platform platform, int action, long downTime, long eventTime, PointerState pointers,
      boolean waitForDispatch, int injectedEvents) {
    sleepUntil(platform, eventTime);
    if (!platform.dispatch(action, downTime, eventTime, pointers, waitForDispatch)) {
      throw new InputInjectionRefused(injectedEvents, motionEventActionName(action));
    }
    return injectedEvents + 1;
  }

  /** The wire name of a MotionEvent action, for the refusal's `refusedEvent` evidence. */
  static String motionEventActionName(int action) {
    int masked = action & MotionEvent.ACTION_MASK;
    switch (masked) {
      case MotionEvent.ACTION_DOWN:
        return "DOWN";
      case MotionEvent.ACTION_UP:
        return "UP";
      case MotionEvent.ACTION_MOVE:
        return "MOVE";
      case MotionEvent.ACTION_CANCEL:
        return "CANCEL";
      case MotionEvent.ACTION_POINTER_DOWN:
        return "POINTER_DOWN";
      case MotionEvent.ACTION_POINTER_UP:
        return "POINTER_UP";
      default:
        return Integer.toString(masked);
    }
  }

  private static void sleepUntil(Platform platform, long targetUptimeMs) {
    long delayMs = targetUptimeMs - platform.now();
    if (delayMs > 0) platform.sleep(delayMs);
  }

  private static void injectCancel(
      Platform platform, long downTime, long eventTime, PointerState pointers,
      int injectedEvents) {
    try {
      injectEvent(
          platform,
          MotionEvent.ACTION_CANCEL,
          downTime,
          eventTime,
          pointers,
          true,
          injectedEvents);
    } catch (RuntimeException ignored) {
      // Preserve the original injection failure.
    }
  }

  private static Platform uiAutomationPlatform(UiAutomation automation) {
    return new Platform() {
      @Override
      public boolean dispatch(
          int action, long downTime, long eventTime, PointerState pointers,
          boolean waitForDispatch) {
        MotionEvent event =
            TouchEvents.obtain(downTime, eventTime, action, pointers.x, pointers.y, 0);
        try {
          return UiAutomationInputDispatcher.inject(automation, event, waitForDispatch);
        } finally {
          event.recycle();
        }
      }

      @Override
      public long now() {
        return SystemClock.uptimeMillis();
      }

      // SystemClock.sleep ignores an interrupt and restores the flag, so a canceled request still
      // lifts the second contact instead of leaving a lone tap behind.
      @Override
      public void sleep(long millis) {
        SystemClock.sleep(millis);
      }

      @Override
      public int doubleTapTimeoutMs() {
        return ViewConfiguration.getDoubleTapTimeout();
      }
    };
  }

  static final class PointerState {
    final int count;
    final float[] x;
    final float[] y;

    PointerState(float[] x, float[] y) {
      this.count = x.length;
      this.x = x;
      this.y = y;
    }

    PointerState firstN(int pointerCount) {
      if (pointerCount == count) return this;
      return new PointerState(
          java.util.Arrays.copyOf(x, pointerCount), java.util.Arrays.copyOf(y, pointerCount));
    }
  }
}
