package com.callstack.agentdevice.snapshothelper;

import java.io.IOException;

/**
 * Bounds how long a session waits for its next command, so a helper whose host is gone releases
 * {@code UiAutomation} on its own. Only an authenticated command renews the window: a peer the
 * session refuses cannot keep the helper alive.
 */
final class SessionIdleWait {
  /** Matches the idle windows of the daemon and of a retained iOS runner. */
  static final long DEFAULT_TIMEOUT_MS = 5 * 60_000;

  /** Waits for a connection for at most one relative duration. */
  @FunctionalInterface
  interface ConnectionPoll {
    boolean awaitConnection(int timeoutMs) throws IOException;
  }

  private final SessionPeerPolicy.MonotonicClock clock;
  private final long timeoutMs;
  private long deadlineAtMs;

  SessionIdleWait(SessionPeerPolicy.MonotonicClock clock, long timeoutMs) {
    if (timeoutMs <= 0) {
      throw new IllegalArgumentException("sessionIdleTimeoutMs must be positive");
    }
    this.clock = clock;
    this.timeoutMs = timeoutMs;
    renew();
  }

  /** Starts a new window. The caller renews after a command, so its own run time never counts. */
  void renew() {
    deadlineAtMs = clock.nowMs() + timeoutMs;
  }

  /**
   * Whether a connection is ready to accept; false once the window has passed without one. A
   * connection that is already waiting when the window ends is still served.
   */
  boolean awaitConnection(ConnectionPoll poll) throws IOException {
    while (true) {
      long remainingMs = Math.max(0, deadlineAtMs - clock.nowMs());
      if (poll.awaitConnection((int) Math.min(remainingMs, Integer.MAX_VALUE))) return true;
      if (remainingMs == 0) return false;
    }
  }
}
