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
    assertTextAttributeAdmitsMaximumFill();
    assertDocumentLimitedTextMarksClip();
    assertWindowBudgetUsesDocumentLength();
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

  private static void assertTextAttributeAdmitsMaximumFill() {
    StringBuilder value = new StringBuilder();
    for (int index = 0; index < 64 * 1024; index += 1) value.append('"');
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.Stats stats = new AccessibilityTreeXml.Stats();
    AccessibilityTreeXml.appendTextAttribute(xml, value, stats, AccessibilityTreeXml.MAX_XML_CHARS);
    if (stats.truncated || xml.indexOf("text-clipped") >= 0
        || xml.length() != " text=\"\"".length() + 6 * 64 * 1024) {
      throw new AssertionError("Maximum admitted fill text must remain complete after XML escaping");
    }
  }

  private static void assertWindowBudgetUsesDocumentLength() {
    StringBuilder document = new StringBuilder("<hierarchy>");
    while (AccessibilityTreeXml.remainingDocumentChars(document) > 16) {
      document.append('x');
    }
    StringBuilder nextWindow = new StringBuilder();
    AccessibilityTreeXml.Stats stats = new AccessibilityTreeXml.Stats();
    AccessibilityTreeXml.appendTextAttribute(
        nextWindow, "&".repeat(64), stats, AccessibilityTreeXml.remainingDocumentChars(document));
    if (!stats.truncated || nextWindow.length() > 16) {
      throw new AssertionError("A second window must use only the document's remaining characters");
    }
  }

  private static void assertDocumentLimitedTextMarksClip() {
    StringBuilder xml = new StringBuilder();
    AccessibilityTreeXml.Stats stats = new AccessibilityTreeXml.Stats();
    AccessibilityTreeXml.appendTextAttribute(xml, "x".repeat(70 * 1024), stats, 64 * 1024);
    if (!stats.truncated || !xml.toString().endsWith(" text-clipped=\"true\"")
        || xml.length() > 64 * 1024) {
      throw new AssertionError("Document-limited text must report its clip within the document budget");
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
