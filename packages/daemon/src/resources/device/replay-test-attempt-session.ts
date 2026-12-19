/**
 * The parent session of a replay test attempt session (#5129), or `undefined` when the name is
 * not one. The attempt naming is owned by `buildReplayTestSessionName` in
 * `@agent-device/replay-test`; this mirror reads the same shape back — a `:test:` segment whose
 * invocation id, case number, flow slug, and attempt number carry no colons — because the claim
 * gates run where that package is not importable. A name that merely resembles the shape grants
 * nothing by itself: the borrow still requires the named parent's own live claim, recorded by
 * this daemon from the borrowing request's workspace.
 */
const REPLAY_TEST_ATTEMPT_SESSION_SUFFIX =
  /:test:[a-z0-9]+(?:-[a-z0-9]+)*:[1-9][0-9]*(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?:attempt-[1-9][0-9]*$/;

export function replayTestAttemptParentSession(session: string): string | undefined {
  const match = REPLAY_TEST_ATTEMPT_SESSION_SUFFIX.exec(session);
  return match?.index ? session.slice(0, match.index) : undefined;
}
