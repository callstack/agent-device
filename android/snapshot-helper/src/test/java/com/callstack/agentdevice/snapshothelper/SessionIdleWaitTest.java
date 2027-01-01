package com.callstack.agentdevice.snapshothelper;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.function.IntPredicate;
import java.util.function.IntUnaryOperator;

public final class SessionIdleWaitTest {
  private SessionIdleWaitTest() {}

  static void run() throws Exception {
    endsWhenTheWindowPassesWithoutAConnection();
    wakesEarlyWithoutEndingTheSession();
    servesAConnectionThatIsWaitingWhenTheWindowEnds();
    onlyARenewalExtendsTheWindow();
    rejectsAWindowThatIsNotPositive();
  }

  private static void endsWhenTheWindowPassesWithoutAConnection() throws Exception {
    Session session = new Session();
    expect(!session.await(timeoutMs -> timeoutMs, timeoutMs -> false), "An idle session must end");
    // One sleep for the whole window, then one look at the backlog: no periodic wakeups.
    session.expectPolls(300, 0);
  }

  /** An interrupted poll returns before its duration; the rest of the window still counts. */
  private static void wakesEarlyWithoutEndingTheSession() throws Exception {
    Session session = new Session();
    expect(
        session.await(timeoutMs -> 100, timeoutMs -> timeoutMs < 300),
        "A connection inside the window must be accepted");
    session.expectPolls(300, 200);
  }

  private static void servesAConnectionThatIsWaitingWhenTheWindowEnds() throws Exception {
    Session session = new Session();
    expect(
        session.await(timeoutMs -> timeoutMs, timeoutMs -> timeoutMs == 0),
        "A command that raced the expiry must be served");
  }

  private static void onlyARenewalExtendsTheWindow() throws Exception {
    Session session = new Session();
    expect(session.awaitPeerAfter200Ms(), "The first peer connects at 200 ms");
    expect(!session.awaitPeerAfter200Ms(), "A refused peer must not extend the window");
    expect(session.nowMs == 300, "The window moved to " + session.nowMs);
    session.idle.renew();
    expect(session.awaitPeerAfter200Ms(), "A renewed window accepts again");
  }

  private static void rejectsAWindowThatIsNotPositive() {
    try {
      new SessionIdleWait(() -> 0, 0);
      throw new AssertionError("Expected a zero window to be rejected");
    } catch (IllegalArgumentException expected) {
      // An unbounded session is what this class exists to prevent.
    }
  }

  /** A 300 ms window on a fake clock that only a poll moves. */
  private static final class Session {
    private long nowMs;
    private final List<Integer> polls = new ArrayList<>();
    private final SessionIdleWait idle = new SessionIdleWait(() -> nowMs, 300);

    boolean await(IntUnaryOperator elapsedMs, IntPredicate connects) throws Exception {
      return idle.awaitConnection(
          timeoutMs -> {
            polls.add(timeoutMs);
            nowMs += elapsedMs.applyAsInt(timeoutMs);
            return connects.test(timeoutMs);
          });
    }

    boolean awaitPeerAfter200Ms() throws Exception {
      return await(timeoutMs -> Math.min(timeoutMs, 200), timeoutMs -> timeoutMs > 200);
    }

    void expectPolls(Integer... expected) {
      expect(polls.equals(Arrays.asList(expected)), "Unexpected polls: " + polls);
    }
  }

  private static void expect(boolean condition, String message) {
    if (!condition) throw new AssertionError(message);
  }
}
