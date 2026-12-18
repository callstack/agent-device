package com.callstack.agentdevice.snapshothelper;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

public final class FillSequenceTest {
  private FillSequenceTest() {}

  public static void main(String[] args) {
    run();
  }

  static void run() {
    clearsCacheAndVerifiesTargetBeforeTapping();
    refusesToTapWhenRefreshedBoundsNoLongerContainFillPoint();
    refusesToTapWhenPreTapRefreshFails();
    refusesToSetTextWhenTargetBecomesNonEditableAfterFocus();
    allowsTextEntryWhenImeShiftsBoundsAfterTap();
  }

  private static void clearsCacheAndVerifiesTargetBeforeTapping() {
    FakeTarget target = new FakeTarget();
    FakeOperations ops = new FakeOperations(target);

    FillSequence.run(ops, 100, 200, "hello");

    expect(
        ops.calls,
        "clearCache",
        "find 100,200",
        "refresh",
        "tap 100,200",
        "requireTextEntryTime",
        "refresh",
        "focus",
        "setText hello",
        "recycle");
  }

  private static void refusesToTapWhenRefreshedBoundsNoLongerContainFillPoint() {
    FakeTarget target = new FakeTarget();
    target.containsPointAfterFirstRefresh = false;
    FakeOperations ops = new FakeOperations(target);

    expectIllegalState(
        () -> FillSequence.run(ops, 100, 200, "hello"), "No editable field at the fill point");
    expect(ops.calls, "clearCache", "find 100,200", "refresh", "recycle");
  }

  private static void refusesToTapWhenPreTapRefreshFails() {
    FakeTarget target = new FakeTarget();
    target.firstRefreshResult = false;
    FakeOperations ops = new FakeOperations(target);

    expectIllegalState(
        () -> FillSequence.run(ops, 100, 200, "hello"), "No editable field at the fill point");
    expect(ops.calls, "clearCache", "find 100,200", "refresh", "recycle");
  }

  private static void refusesToSetTextWhenTargetBecomesNonEditableAfterFocus() {
    FakeTarget target = new FakeTarget();
    target.editableAfterSecondRefresh = false;
    FakeOperations ops = new FakeOperations(target);

    expectIllegalState(
        () -> FillSequence.run(ops, 100, 200, "hello"),
        "Fill target is no longer editable after focus");
    expect(
        ops.calls,
        "clearCache",
        "find 100,200",
        "refresh",
        "tap 100,200",
        "requireTextEntryTime",
        "refresh",
        "recycle");
  }

  private static void allowsTextEntryWhenImeShiftsBoundsAfterTap() {
    FakeTarget target = new FakeTarget();
    target.containsPointAfterSecondRefresh = false;
    FakeOperations ops = new FakeOperations(target);

    FillSequence.run(ops, 100, 200, "hello");

    expect(
        ops.calls,
        "clearCache",
        "find 100,200",
        "refresh",
        "tap 100,200",
        "requireTextEntryTime",
        "refresh",
        "focus",
        "setText hello",
        "recycle");
  }

  private static void expectIllegalState(Runnable action, String expectedMessage) {
    try {
      action.run();
    } catch (IllegalStateException error) {
      if (!expectedMessage.equals(error.getMessage())) {
        throw new AssertionError("Expected " + expectedMessage + ", got " + error.getMessage());
      }
      return;
    }
    throw new AssertionError("Expected IllegalStateException: " + expectedMessage);
  }

  private static void expect(List<String> actual, String... expected) {
    List<String> expectedList = Arrays.asList(expected);
    if (!expectedList.equals(actual)) {
      throw new AssertionError("Expected " + expectedList + ", got " + actual);
    }
  }

  private static final class FakeOperations implements FillSequence.Operations {
    final List<String> calls = new ArrayList<>();
    private final FakeTarget target;

    FakeOperations(FakeTarget target) {
      this.target = target;
      this.target.calls = this.calls;
    }

    @Override
    public void clearAccessibilityCache() {
      calls.add("clearCache");
    }

    @Override
    public FillSequence.Target findEditableAtPoint(int x, int y) {
      calls.add("find " + x + "," + y);
      return target;
    }

    @Override
    public void tap(int x, int y) {
      calls.add("tap " + x + "," + y);
    }

    @Override
    public void requireTextEntryTime() {
      calls.add("requireTextEntryTime");
    }
  }

  private static final class FakeTarget implements FillSequence.Target {
    List<String> calls;
    int refreshCount;
    boolean firstRefreshResult = true;
    boolean containsPointAfterFirstRefresh = true;
    boolean containsPointAfterSecondRefresh = true;
    boolean editableAfterSecondRefresh = true;

    @Override
    public boolean refresh() {
      calls.add("refresh");
      refreshCount += 1;
      return refreshCount > 1 || firstRefreshResult;
    }

    @Override
    public boolean isEditable() {
      return refreshCount < 2 || editableAfterSecondRefresh;
    }

    @Override
    public boolean isEnabled() {
      return true;
    }

    @Override
    public boolean isVisibleToUser() {
      return true;
    }

    @Override
    public boolean containsPoint(int x, int y) {
      return refreshCount >= 2 ? containsPointAfterSecondRefresh : containsPointAfterFirstRefresh;
    }

    @Override
    public boolean isFocused() {
      return false;
    }

    @Override
    public boolean focus() {
      calls.add("focus");
      return true;
    }

    @Override
    public boolean setText(String text) {
      calls.add("setText " + text);
      return true;
    }

    @Override
    public void recycle() {
      calls.add("recycle");
    }
  }
}
