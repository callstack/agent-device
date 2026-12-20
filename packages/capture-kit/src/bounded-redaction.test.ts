import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test, vi } from 'vitest';
import {
  redactAppLogTextsBounded,
  type BoundedRedactionRequest,
  type BoundedRedactionResponse,
} from './bounded-redaction.ts';

// The daemon must never meet a slow rule on its event loop: a worker that cannot answer holds
// its batches until the deadline fails them closed, the loop keeps serving, and the next call
// respawns a worker that redacts for real. The stall is the transport — a test spy holds the
// jobs the real worker never hears — so the rules stay ordinary and safe, and no pathological
// pattern is needed here, or anywhere it could hide.
test('a worker that cannot answer fails its batches closed while the loop keeps serving', async () => {
  const spawned: Worker[] = [];
  const held = vi
    .spyOn(Worker.prototype, 'postMessage')
    .mockImplementation(function (this: Worker) {
      spawned.push(this);
    });
  const startedAt = Date.now();
  let ticks = 0;
  const tick = setInterval(() => {
    ticks += 1;
  }, 5);
  try {
    // Two batches await the held worker at once; one generation serves both. The second's long
    // deadline proves it retires with its sibling: only the generation's retirement ends it,
    // well inside five seconds.
    const [first, second] = await Promise.all([
      redactAppLogTextsBounded([{ text: 'token=ABC', complete: false }], [/token=\w+/g], 100),
      redactAppLogTextsBounded([{ text: 'key=XYZ', complete: false }], [/token=\w+/g], 10_000),
    ]);
    assert.equal(first, undefined, 'the deadline fails the held batch closed');
    assert.equal(second, undefined, 'every batch pending on the worker fails closed');
    assert.equal(
      new Set(spawned).size,
      1,
      'one worker generation serves the concurrent batches',
    );
    assert.ok(
      Date.now() - startedAt < 5_000,
      'the retired sibling ends the second batch inside its own ten-second deadline',
    );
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

// The worker boundary guards every consumer: a complete answer whose results miss the batch's
// jobs fails the batch closed like a failed answer, so no caller pairs a result with the wrong
// value. The batch's own deadline sits far past the assertion: the guard, not the deadline,
// ends it.
test('a complete answer whose results miss the batch fails closed', async () => {
  const posted: { worker: Worker; request: BoundedRedactionRequest }[] = [];
  const held = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    request: BoundedRedactionRequest,
  ) {
    posted.push({ worker: this, request });
  });
  try {
    const pending = redactAppLogTextsBounded(
      [
        { text: 'token=ABC', complete: false },
        { text: 'token=DEF', complete: false },
      ],
      [/token=\w+/g],
      10_000,
    );
    const latest = posted.at(-1);
    assert.ok(latest !== undefined, 'the batch reached the worker');
    latest.worker.emit('message', {
      id: latest.request.id,
      status: 'complete',
      results: [{ text: 'token=ABC', matched: true }],
    } satisfies BoundedRedactionResponse);
    const answeredAt = Date.now();
    assert.equal(await pending, undefined, 'an answer short of the batch fails closed');
    assert.ok(Date.now() - answeredAt < 5_000, 'the guard answered before any deadline');
  } finally {
    held.mockRestore();
  }
});

// A spawn that throws synchronously fails the batch closed like an overrun, and the next call
// spawns for real: one bad spawn neither shows unprotected text nor ends bounded redaction.
test('a spawn that fails fails the batch closed and the next call spawns for real', async () => {
  vi.resetModules();
  let failNextSpawn = true;
  vi.doMock('node:worker_threads', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:worker_threads')>();
    return {
      ...actual,
      Worker: class extends actual.Worker {
        constructor(...args: ConstructorParameters<typeof actual.Worker>) {
          if (failNextSpawn) {
            failNextSpawn = false;
            throw new Error('controlled spawn failure');
          }
          super(...args);
        }
      },
    };
  });
  try {
    const { redactAppLogTextsBounded: bounded } = await import('./bounded-redaction.ts');
    assert.equal(
      await bounded([{ text: 'token=ABC', complete: false }], [/token=\w+/g]),
      undefined,
      'a spawn that throws fails the batch closed',
    );
    assert.deepEqual(
      await bounded([{ text: 'token=ABC', complete: false }], [/token=\w+/g]),
      [{ text: '[REDACTED]', matched: true }],
      'the next call spawns a worker that redacts for real',
    );
  } finally {
    vi.doUnmock('node:worker_threads');
  }
});
