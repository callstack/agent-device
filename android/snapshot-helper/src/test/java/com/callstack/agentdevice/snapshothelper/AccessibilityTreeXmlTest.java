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
    assertScrollAxis(false, true, false, " scroll-axis=\"vertical\"");
    assertScrollAxis(false, false, true, " scroll-axis=\"horizontal\"");
    assertScrollAxis(false, true, true, "");
    assertScrollAxis(false, false, false, "");
    assertScrollAxis(true, true, false, "");
    assertTextClipping();
    assertRangeInfo();
  }

  private static void assertRangeInfo() {
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.appendRangeInfoAttributes(xml, 0, 0.0f, 100.0f, 42.0f);
    String expected =
        " range=\"true\" range-type=\"0\" range-min=\"0.0\" range-max=\"100.0\""
            + " range-current=\"42.0\"";
    if (!expected.equals(xml.toString())) {
      throw new AssertionError("Expected " + expected + ", got " + xml);
    }
    xml.setLength(0);
    AccessibilityTreeXml.appendRangeInfoAttributes(xml, 1, Float.NaN, 1.0f, 0.5f);
    String expectedNaN = " range=\"true\" range-type=\"1\"";
    if (!expectedNaN.equals(xml.toString())) {
      throw new AssertionError("Expected " + expectedNaN + ", got " + xml);
    }
    xml.setLength(0);
    AccessibilityTreeXml.appendRangeInfoAttributes(xml, 1, 0.0f, Float.POSITIVE_INFINITY, 0.5f);
    if (!expectedNaN.equals(xml.toString())) {
      throw new AssertionError("Expected " + expectedNaN + ", got " + xml);
    }
  }

  private static void assertScrollAxis(
      boolean pages, boolean vertical, boolean horizontal, String expected) {
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.appendScrollAxisAttribute(xml, pages, vertical, horizontal);
    if (!expected.equals(xml.toString())) {
      throw new AssertionError("Expected " + expected + ", got " + xml);
    }
  }

  private static void assertTextClipping() {
    String complete = "x".repeat(AccessibilityTreeXml.MAX_TEXT_CHARS);
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.appendTextAttribute(xml, complete);
    if (!xml.toString().equals(" text=\"" + complete + "\"")) {
      throw new AssertionError("Text at the limit must stay complete and unmarked");
    }
    xml.setLength(0);
    AccessibilityTreeXml.appendTextAttribute(xml, complete + "y");
    if (!xml.toString().equals(" text=\"" + complete + "\" text-clipped=\"true\"")) {
      throw new AssertionError("Text past the limit must keep its prefix and mark the clip");
    }
    String split = "x".repeat(AccessibilityTreeXml.MAX_TEXT_CHARS - 1) + "\uD83D\uDE00";
    String prefix = split.substring(0, AccessibilityTreeXml.MAX_TEXT_CHARS - 1);
    xml.setLength(0);
    AccessibilityTreeXml.appendTextAttribute(xml, split);
    if (!xml.toString().equals(" text=\"" + prefix + "\" text-clipped=\"true\"")) {
      throw new AssertionError("A clip must not split a surrogate pair");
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
