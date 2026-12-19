import assert from 'node:assert/strict';
import { test } from 'vitest';
import { redactAppLogText, redactCompleteAppLogText } from './app-log-files.ts';
import { redactAppLogTextsBounded } from './bounded-redaction.ts';

// The worker runs the writer's own functions, so its output is the writer's output.
test('the bounded worker matches the writer over the same text and patterns', async () => {
  const patterns = [/token=\w+/gi, /PRIVATE/gi];
  const text = 'GET https://example.test {"url":"https://x/items?token=ABC"} PRIVATE\nmarker';
  const results = await redactAppLogTextsBounded(
    [
      { text, complete: true },
      { text: 'token=ABC PRIVATE', complete: false },
    ],
    patterns,
  );

  assert.deepEqual(results, [
    redactCompleteAppLogText(text, patterns),
    redactAppLogText('token=ABC PRIVATE', patterns),
  ]);
  assert.match(results?.[0] ?? '', /\[REDACTED\]/);
});

// A pathological host pattern overruns the deadline: the batch fails closed and the event loop
// keeps serving, so the daemon is not stalled by app-controlled text meeting a slow rule.
test('a pathological pattern times out without blocking the event loop', async () => {
  const pathological = /(a+)+!/.source;
  const startedAt = Date.now();
  let ticks = 0;
  const tick = setInterval(() => {
    ticks += 1;
  }, 5);
  try {
    const results = await redactAppLogTextsBounded(
      [{ text: `${'a'.repeat(40)}?`, complete: true }],
      [new RegExp(pathological, 'g')],
      100,
    );
    assert.equal(results, undefined);
    assert.ok(Date.now() - startedAt < 5_000, 'the deadline ends the batch');
    assert.ok(ticks > 0, 'the event loop kept running while the pattern backtracked');
  } finally {
    clearInterval(tick);
  }
});

test('no jobs redact to nothing without spawning', async () => {
  assert.deepEqual(await redactAppLogTextsBounded([], [/x/g]), []);
});
