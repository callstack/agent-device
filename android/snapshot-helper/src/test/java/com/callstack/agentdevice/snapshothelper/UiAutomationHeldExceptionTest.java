package com.callstack.agentdevice.snapshothelper;

public final class UiAutomationHeldExceptionTest {
  private UiAutomationHeldExceptionTest() {}

  static void run() {
    IllegalStateException refused =
        new IllegalStateException(
            "UiAutomationService android.accessibilityservice."
                + "IAccessibilityServiceClient$Stub$Proxy@47554b4already registered!");
    IllegalStateException typed = UiAutomationHeldException.typed(refused);
    expect(typed instanceof UiAutomationHeldException, "A refused connection must be typed");
    expect(typed.getCause() == refused, "The platform error must stay the cause");
    for (String message : new String[] {"Cannot call disconnect() while connecting", null}) {
      IllegalStateException other = new IllegalStateException(message);
      expect(UiAutomationHeldException.typed(other) == other, "Other errors must pass unchanged");
    }
  }

  private static void expect(boolean condition, String message) {
    if (!condition) throw new AssertionError(message);
  }
}
