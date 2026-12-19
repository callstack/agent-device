import { expect, test } from 'vitest';
import { replayTestAttemptParentSession } from '../replay-test-attempt-session.ts';

// The shapes below are the ones `buildReplayTestSessionName` in @agent-device/replay-test
// produces; that package's own tests pin the builder, and these pin the mirror the claim
// gates read.
test.for([
  ['default:test:suite-1:1-first-launch:attempt-1', 'default'],
  ['s:test:suite1:1:attempt-1', 's'],
  ['outer:test:9k2-x:12-checkout-flow:attempt-3', 'outer'],
  ['cwd:ab12cd34ef567890:default:test:suite-1:2:attempt-2', 'cwd:ab12cd34ef567890:default'],
  // A parent whose own name carries the shape: the nearest suffix is the attempt's.
  ['a:test:x:1-y:attempt-1:test:z:2-w:attempt-1', 'a:test:x:1-y:attempt-1'],
  ['outer:test:suite-1:1:attempt-10', 'outer'],
])('reads the parent of an attempt session', ([session, parent]) => {
  expect(replayTestAttemptParentSession(session)).toBe(parent);
});

test.for([
  'default',
  'outer-parent',
  // Not the attempt shape: no attempt suffix, a zero index, an uppercase segment, a colon
  // inside the invocation id, or a bare `test` segment.
  'default:test:suite-1:1-first-launch',
  'default:test:suite-1:1-first-launch:attempt-0',
  'default:test:suite-1:0-first-launch:attempt-1',
  'default:test:Suite-1:1-first-launch:attempt-1',
  'default:test:sui:te:1-first-launch:attempt-1',
  'default:test::1-first-launch:attempt-1',
  'default:test:suite-1:1-first-launch:attempt-1:extra',
  ':test:suite-1:1-first-launch:attempt-1',
])('reads no parent of a non-attempt session', (session) => {
  expect(replayTestAttemptParentSession(session)).toBeUndefined();
});
