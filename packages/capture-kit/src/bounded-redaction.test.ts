import assert from 'node:assert/strict';
import { test } from 'vitest';
import { redactAppLogTextsBounded } from './bounded-redaction.ts';

// A pathological host pattern overruns the deadline: the batch fails closed, the event loop
// keeps serving, and the next call respawns the worker.
test('a pathological pattern times out without blocking the event loop', async () => {
  const startedAt = Date.now();
  let ticks = 0;
  const tick = setInterval(() => {
    ticks += 1;
  }, 5);
  try {
    const results = await redactAppLogTextsBounded(
      [{ text: `${'a'.repeat(40)}?`, complete: true }],
      [/(a+)+!/g],
      100,
    );
    assert.equal(results, undefined);
    assert.ok(Date.now() - startedAt < 5_000, 'the deadline ends the batch');
    assert.ok(ticks > 0, 'the event loop kept running while the pattern backtracked');
  } finally {
    clearInterval(tick);
  }
  const after = await redactAppLogTextsBounded(
    [{ text: 'token=ABC', complete: false }],
    [/token=\w+/g],
  );
  assert.deepEqual(after, [{ text: '[REDACTED]', matched: true }]);
});

// A rule whose replacement equals the text still reports the match: comparing outputs cannot
// see it, and the render boundary masks raw from the flag.
test('a match whose replacement equals the text reports matched', async () => {
  const results = await redactAppLogTextsBounded(
    [
      { text: '[REDACTED]', complete: false },
      { text: 'clean line\n', complete: false },
    ],
    [/^\[.*\]$/g],
  );
  assert.deepEqual(results, [
    { text: '[REDACTED]', matched: true },
    { text: 'clean line\n', matched: false },
  ]);
});
