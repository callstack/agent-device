package com.callstack.agentdevice.snapshothelper;

/**
 * Sequences one accessibility-backed fill: drop the node cache, locate and re-verify the editable
 * target before injecting input, tap to focus, refresh after focus, and replace the field text.
 */
final class FillSequence {
  interface Target {
    boolean refresh();

    boolean isEditable();

    boolean isEnabled();

    boolean isVisibleToUser();

    boolean containsPoint(int x, int y);

    boolean isFocused();

    boolean focus();

    boolean setText(String text);

    void recycle();
  }

  interface Operations {
    void clearAccessibilityCache();

    Target findEditableAtPoint(int x, int y);

    void tap(int x, int y);

    void requireTextEntryTime();
  }

  private FillSequence() {}

  static void run(Operations ops, int x, int y, String text) {
    Target target = null;
    try {
      ops.clearAccessibilityCache();
      target = ops.findEditableAtPoint(x, y);
      if (target == null) {
        throw new IllegalStateException("No editable field at the fill point");
      }
      if (!target.refresh() || !isEditableAtPoint(target, x, y)) {
        throw new IllegalStateException("No editable field at the fill point");
      }
      ops.tap(x, y);
      ops.requireTextEntryTime();
      if (!target.refresh()) {
        throw new IllegalStateException("Fill target disappeared after focus");
      }
      if (!isEditableTarget(target)) {
        throw new IllegalStateException("Fill target is no longer editable after focus");
      }
      if (!target.isFocused() && !target.focus()) {
        throw new IllegalStateException("Field focus was refused");
      }
      if (!target.setText(text)) {
        throw new IllegalStateException("Field text replacement was refused");
      }
    } finally {
      if (target != null) target.recycle();
    }
  }

  private static boolean isEditableTarget(Target target) {
    return target.isEditable() && target.isEnabled() && target.isVisibleToUser();
  }

  private static boolean isEditableAtPoint(Target target, int x, int y) {
    return isEditableTarget(target) && target.containsPoint(x, y);
  }
}
