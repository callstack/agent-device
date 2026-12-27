import assert from 'node:assert/strict';
import { test } from 'vitest';
import { selector } from './selector-read-utils.ts';
import {
  createFakeClock,
  createSettleDevice,
  welcomeSnapshot,
} from './__tests__/settle-device-fixtures.ts';

// The screen answers the press `answersAfterMs` after it; until then a capture shows the old screen.
for (const { answersAfterMs, waitedMs, captures } of [
  { answersAfterMs: 0, waitedMs: 502, captures: 3 },
  // Captured before the answer: the second capture comes at 100 ms, the third at 300 ms as before.
  { answersAfterMs: 50, waitedMs: 602, captures: 4 },
  { answersAfterMs: 200, waitedMs: 802, captures: 5 },
  // Nothing changes: the quiet window is the same, with one more capture inside it.
  { answersAfterMs: Infinity, waitedMs: 502, captures: 4 },
]) {
  test(`settle looks again early at a screen that answers after ${answersAfterMs} ms`, async () => {
    const clock = createFakeClock();
    let pressedAtMs = Infinity;
    const answered = welcomeSnapshot();
    answered.nodes[1]!.label = 'Next (1)';
    const device = createSettleDevice({
      stored: welcomeSnapshot(),
      clock,
      tap: async () => {
        pressedAtMs = clock.now();
        return { ok: true };
      },
      captureSnapshot: () => ({
        snapshot: clock.now() - pressedAtMs >= answersAfterMs ? answered : welcomeSnapshot(),
      }),
    });

    const { settle } = await device.interactions.press(selector('label=Home'), {
      session: 'default',
      settle: { quietMs: 500, timeoutMs: 10_000 },
    });

    assert.equal(settle?.settled, true);
    assert.equal(settle?.waitedMs, waitedMs);
    assert.equal(settle?.captures, captures);
  });
}
