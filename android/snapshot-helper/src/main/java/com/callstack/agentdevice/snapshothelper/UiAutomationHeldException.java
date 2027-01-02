package com.callstack.agentdevice.snapshothelper;

/**
 * Another client is connected to UiAutomation, which Android gives to one client at a time. The
 * host reads this class name as the failure's {@code errorType}.
 */
final class UiAutomationHeldException extends IllegalStateException {
  private UiAutomationHeldException(IllegalStateException cause) {
    super("Another client is connected to Android UiAutomation", cause);
  }

  /** Android reports the refusal only as a message: "UiAutomationService ... already registered!". */
  static IllegalStateException typed(IllegalStateException error) {
    String message = error.getMessage();
    return message != null && message.contains("already registered")
        ? new UiAutomationHeldException(error)
        : error;
  }
}
