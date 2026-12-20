import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test, vi } from 'vitest';
import { redactAppLogTextsBounded } from './bounded-redaction.ts';

// The daemon must never meet a slow rule on its event loop: a worker that cannot answer holds
// its batches until the deadline fails them closed, the loop keeps serving, and the next call
// respawns a worker that redacts for real. The stall is the transport — a test spy holds the
// jobs the real worker never hears — so the rules stay ordinary and safe, and no pathological
// pattern is needed here, or anywhere it could hide.
test('a worker that cannot answer fails its batches closed while the loop keeps serving', async () => {
  const spawned: Worker[] = [];
  let holding = true;
  const postMessage = Worker.prototype.postMessage;
  const held = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    value: unknown,
    transferList?: unknown,
  ) {
    spawned.push(this);
    if (!holding) postMessage.call(this, value, transferList as readonly Transferable[]);
  });
  const startedAt = Date.now();
  let ticks = 0;
  const tick = setInterval(() => {
    ticks += 1;
  }, 5);
  try {
    // Two batches await the held worker at once; one generation serves both.
    const [first, second] = await Promise.all([
      redactAppLogTextsBounded([{ text: 'token=ABC', complete: false }], [/token=\w+/g], 100),
      redactAppLogTextsBounded([{ text: 'key=XYZ', complete: false }], [/token=\w+/g], 100),
    ]);
    assert.equal(first, undefined, 'the deadline fails the held batch closed');
    assert.equal(second, undefined, 'every batch pending on the worker fails closed');
    assert.equal(
      new Set(spawned).size,
      1,
      'one worker generation serves the concurrent batches',
    );
    assert.ok(Date.now() - startedAt < 5_000, 'the deadline ends the batches');
    assert.ok(ticks > 0, 'the event loop kept running through the stall');
  } finally {
    clearInterval(tick);
    held.mockRestore();
  }
  // The generation that follows inherits none of the retired one's late events: the reply the
  // held worker would send now carries the new generation's batch id and changes nothing, and
  // the round trip below redacts for real.
  const retired = spawned[0];
  assert.ok(retired !== undefined, 'the held worker was spawned');
  const recovered = redactAppLogTextsBounded([{ text: 'token=ABC', complete: false }], [
    /token=\w+/g,
  ]);
  retired.emit('message', {
    id: 1,
    status: 'complete',
    results: [{ text: 'POISONED', matched: true }],
  });
  assert.deepEqual(await recovered, [{ text: '[REDACTED]', matched: true }]);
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
