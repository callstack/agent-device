package com.callstack.agentdevice.snapshothelper;

public final class SnapshotHelperTestSuite {
  private SnapshotHelperTestSuite() {}

  public static void main(String[] args) throws Exception {
    PointerEventScheduleTest.run();
    PressSequenceTest.run();
    GestureInjectionRefusalTest.run();
    FillSequenceTest.run();
    FillTextEntryTimeTest.run();
    AccessibilityCaptureStabilizerTest.run();
    AccessibilityReadBatchTest.run();
    AccessibilityTreeXmlTest.run();
    BoundedUiAutomationConnectionTest.run();
    SessionPeerPolicyTest.run();
    SessionHandshakeTest.run();
    SessionResponseWriterTest.run();
    SessionFrameWriterTest.run();
    UiAutomationHeldExceptionTest.run();
    GestureViewportReaderTest.run();
    DisplayExtentTest.run();
    ScreenshotDisplayTest.run();
  }
}
