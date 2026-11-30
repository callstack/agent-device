package com.callstack.agentdevice.snapshothelper;

public final class AccessibilityTreeXmlTest {
  private AccessibilityTreeXmlTest() {}

  static void run() {
    assertBounds("bounds", -40, 0, 1080, 2400, " bounds=\"[-40,0][1080,2400]\"");
    assertBounds(
        "window-bounds", Integer.MIN_VALUE, -1, 0, Integer.MAX_VALUE,
        " window-bounds=\"[-2147483648,-1][0,2147483647]\"");
    assertLongClickable(true, " long-clickable=\"true\"");
    assertLongClickable(false, " long-clickable=\"false\"");
    assertAppAttributeBoundsEscapedOutput();
  }

  private static void assertAppAttributeBoundsEscapedOutput() {
    StringBuilder value = new StringBuilder();
    for (int index = 0; index < 64 * 1024; index += 1) value.append('&');
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.Stats stats = new AccessibilityTreeXml.Stats();
    AccessibilityTreeXml.appendAppAttribute(xml, "text", value, stats);
    if (xml.length() > 64 * 1024 + " text=\"\" text-clipped=\"true\"".length()) {
      throw new AssertionError("Escaped app attribute exceeded its serialized limit");
    }
    if (stats.truncated || !xml.toString().endsWith(" text-clipped=\"true\"")) {
      throw new AssertionError("Clipped value must stay distinct from missing nodes and stay well formed");
    }
  }

  private static void assertLongClickable(boolean longClickable, String expected) {
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.appendLongClickableAttribute(xml, longClickable);
    if (!expected.equals(xml.toString())) {
      throw new AssertionError("Expected " + expected + ", got " + xml);
    }
  }

  private static void assertBounds(
      String name, int left, int top, int right, int bottom, String expected) {
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.appendBoundsAttribute(xml, name, left, top, right, bottom);
    if (!expected.equals(xml.toString())) {
      throw new AssertionError("Expected " + expected + ", got " + xml);
    }
  }
}
