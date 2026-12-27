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
    refusesToTapWhenNoTargetIsFound();
    refusesToTapWhenTargetIsNotEditableDisabledOrHidden();
    refusesToSetTextWhenTargetIsDisabledOrHiddenAfterFocus();
    refusesToSetTextWhenTargetDisappearsAfterFocus();
    skipsFocusWhenTargetIsAlreadyFocused();
    reportsRefusedFocusAndTextReplacement();
  }

  private static void clearsCacheAndVerifiesTargetBeforeTapping() {
    expectFullFillSequence(new FakeTarget());
  }

  private static void refusesToTapWhenRefreshedBoundsNoLongerContainFillPoint() {
    FakeTarget target = new FakeTarget();
    target.containsPointAfterFirstRefresh = false;
    expectPreTapRejection(target);
  }

  private static void refusesToTapWhenPreTapRefreshFails() {
    FakeTarget target = new FakeTarget();
    target.firstRefreshResult = false;
    expectPreTapRejection(target);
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
    expectFullFillSequence(target);
  }

  private static void refusesToTapWhenNoTargetIsFound() {
    FakeOperations ops = new FakeOperations(null);

    expectIllegalState(
        () -> FillSequence.run(ops, 100, 200, "hello"), "No editable field at the fill point");
    expect(ops.calls, "clearCache", "find 100,200");
  }

  private static void refusesToTapWhenTargetIsNotEditableDisabledOrHidden() {
    FakeTarget notEditable = new FakeTarget();
    notEditable.editableBeforeTap = false;
    expectPreTapRejection(notEditable);

    FakeTarget disabled = new FakeTarget();
    disabled.enabledBeforeTap = false;
    expectPreTapRejection(disabled);

    FakeTarget hidden = new FakeTarget();
    hidden.visibleBeforeTap = false;
    expectPreTapRejection(hidden);
  }

  private static void refusesToSetTextWhenTargetIsDisabledOrHiddenAfterFocus() {
    FakeTarget disabled = new FakeTarget();
    disabled.enabledAfterTap = false;
    expectPostTapFailure(disabled, "Fill target is no longer editable after focus");

    FakeTarget hidden = new FakeTarget();
    hidden.visibleAfterTap = false;
    expectPostTapFailure(hidden, "Fill target is no longer editable after focus");
  }

  private static void refusesToSetTextWhenTargetDisappearsAfterFocus() {
    FakeTarget target = new FakeTarget();
    target.secondRefreshResult = false;
    expectPostTapFailure(target, "Fill target disappeared after focus");
  }

  private static void skipsFocusWhenTargetIsAlreadyFocused() {
    FakeTarget target = new FakeTarget();
    target.focused = true;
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
        "setText hello",
        "recycle");
  }

  private static void reportsRefusedFocusAndTextReplacement() {
    FakeTarget focusRefused = new FakeTarget();
    focusRefused.focusResult = false;
    expectPostTapFailure(focusRefused, "Field focus was refused", "focus");

    FakeTarget textRefused = new FakeTarget();
    textRefused.setTextResult = false;
    expectPostTapFailure(
        textRefused, "Field text replacement was refused", "focus", "setText hello");
  }

  private static void expectPostTapFailure(
      FakeTarget target, String message, String... callsAfterRefresh) {
    FakeOperations ops = new FakeOperations(target);

    expectIllegalState(() -> FillSequence.run(ops, 100, 200, "hello"), message);
    List<String> expected =
        new ArrayList<>(
            Arrays.asList(
                "clearCache",
                "find 100,200",
                "refresh",
                "tap 100,200",
                "requireTextEntryTime",
                "refresh"));
    expected.addAll(Arrays.asList(callsAfterRefresh));
    expected.add("recycle");
    expect(ops.calls, expected.toArray(new String[0]));
  }

  private static void expectFullFillSequence(FakeTarget target) {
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

  private static void expectPreTapRejection(FakeTarget target) {
    FakeOperations ops = new FakeOperations(target);

    expectIllegalState(
        () -> FillSequence.run(ops, 100, 200, "hello"), "No editable field at the fill point");
    expect(ops.calls, "clearCache", "find 100,200", "refresh", "recycle");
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
      if (target != null) target.calls = this.calls;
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
    boolean secondRefreshResult = true;
    boolean editableBeforeTap = true;
    boolean editableAfterSecondRefresh = true;
    boolean enabledBeforeTap = true;
    boolean enabledAfterTap = true;
    boolean visibleBeforeTap = true;
    boolean visibleAfterTap = true;
    boolean focused;
    boolean focusResult = true;
    boolean setTextResult = true;

    @Override
    public boolean refresh() {
      calls.add("refresh");
      refreshCount += 1;
      return refreshCount > 1 ? secondRefreshResult : firstRefreshResult;
    }

    @Override
    public boolean isEditable() {
      return refreshCount < 2 ? editableBeforeTap : editableAfterSecondRefresh;
    }

    @Override
    public boolean isEnabled() {
      return refreshCount < 2 ? enabledBeforeTap : enabledAfterTap;
    }

    @Override
    public boolean isVisibleToUser() {
      return refreshCount < 2 ? visibleBeforeTap : visibleAfterTap;
    }

    @Override
    public boolean containsPoint(int x, int y) {
      return refreshCount >= 2 ? containsPointAfterSecondRefresh : containsPointAfterFirstRefresh;
    }

    @Override
    public boolean isFocused() {
      return focused;
    }

    @Override
    public boolean focus() {
      calls.add("focus");
      return focusResult;
    }

    @Override
    public boolean setText(String text) {
      calls.add("setText " + text);
      return setTextResult;
    }

    @Override
    public void recycle() {
      calls.add("recycle");
    }
  }
}
