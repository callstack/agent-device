package com.callstack.agentdevice.snapshothelper;

import android.app.UiAutomation;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.ViewConfiguration;

/** Injects a validated touch plan through UiAutomation with real-time sample pacing. */
final class TouchPlanInjector {
  private static final long DOUBLE_TAP_GAP_MS = 75;

  private TouchPlanInjector() {}

  static int inject(UiAutomation automation, TouchPlan plan) {
    if (TouchPlan.DOUBLE_TAP.equals(plan.kind)) return injectDoubleTap(automation, plan);
    long downTime = SystemClock.uptimeMillis();
    long eventTime = downTime;
    PointerState active = pointerStateAt(plan, 0).firstN(1);
    int count = 0;
    try {
      for (PointerEventSchedule.Step step :
          PointerEventSchedule.create(plan.pointers.length, sampleOffsets(plan))) {
        active = pointerStateAt(plan, step.sampleIndex).firstN(step.pointerCount);
        eventTime = downTime + step.offsetMs;
        injectEvent(
            automation,
            motionEvent(
                downTime, eventTime, motionEventAction(step.action, step.pointerCount), active),
            step.waitForDispatch);
        count += 1;
      }
      return count;
    } catch (RuntimeException error) {
      if (count > 0) injectCancel(automation, downTime, SystemClock.uptimeMillis(), active);
      throw error;
    }
  }

  private static int injectDoubleTap(UiAutomation automation, TouchPlan plan) {
    PointerState pointer = pointerStateAt(plan, 0);
    long firstUp = injectTap(automation, pointer, SystemClock.uptimeMillis(), plan.durationMs, false);
    // SystemClock.sleep ignores an interrupt and restores the flag, so a canceled request still
    // lifts the second contact instead of leaving a lone tap behind.
    sleepUntil(firstUp + DOUBLE_TAP_GAP_MS);
    long secondDown = SystemClock.uptimeMillis();
    if (secondDown - firstUp > ViewConfiguration.getDoubleTapTimeout()) {
      throw new IllegalStateException("The Android double tap window elapsed after the first tap");
    }
    injectTap(automation, pointer, secondDown, plan.durationMs, true);
    return 4;
  }

  private static long injectTap(
      UiAutomation automation, PointerState pointer, long downTime, int durationMs,
      boolean waitForDispatch) {
    injectEvent(automation, motionEvent(downTime, downTime, MotionEvent.ACTION_DOWN, pointer), false);
    try {
      sleepUntil(downTime + durationMs);
      long upTime = SystemClock.uptimeMillis();
      injectEvent(automation, motionEvent(downTime, upTime, MotionEvent.ACTION_UP, pointer),
          waitForDispatch);
      return upTime;
    } catch (RuntimeException error) {
      injectCancel(automation, downTime, SystemClock.uptimeMillis(), pointer);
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

  private static void injectEvent(
      UiAutomation automation, MotionEvent event, boolean waitForDispatch) {
    try {
      sleepUntil(event.getEventTime());
      if (!UiAutomationInputDispatcher.inject(automation, event, waitForDispatch)) {
        throw new IllegalStateException("injectInputEvent returned false");
      }
    } finally {
      event.recycle();
    }
  }

  private static void sleepUntil(long targetUptimeMs) {
    long delayMs = targetUptimeMs - SystemClock.uptimeMillis();
    if (delayMs > 0) SystemClock.sleep(delayMs);
  }

  private static void injectCancel(
      UiAutomation automation, long downTime, long eventTime, PointerState pointers) {
    try {
      injectEvent(
          automation,
          motionEvent(downTime, eventTime, MotionEvent.ACTION_CANCEL, pointers),
          true);
    } catch (RuntimeException ignored) {
      // Preserve the original injection failure.
    }
  }

  private static MotionEvent motionEvent(
      long downTime, long eventTime, int action, PointerState pointers) {
    return TouchEvents.obtain(downTime, eventTime, action, pointers.x, pointers.y, 0);
  }

  private static final class PointerState {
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
