package com.callstack.agentdevice.snapshothelper;

/** Wire-protocol constants shared by the one-shot and persistent-session response paths. */
final class HelperProtocol {
  static final String PROTOCOL = "android-snapshot-helper-v1";
  static final String OUTPUT_FORMAT = "uiautomator-xml";
  /**
   * What the wire can ask of this helper. 3 plans the `doubleTap` touch kind; a helper that predates
   * it rejects the kind, so the host refuses a double tap against such a helper before dispatch.
   */
  static final String HELPER_API_VERSION = "3";

  private HelperProtocol() {}
}
