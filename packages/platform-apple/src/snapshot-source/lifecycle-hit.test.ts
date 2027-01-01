import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SnapshotBridgeManager } from './lifecycle.ts';
import {
  bridge,
  createLifecycleFixture,
  deadline,
  installTimerOrderedTime,
  limits,
  target,
} from './lifecycle.fixtures.ts';

installTimerOrderedTime();
const point = { x: 25, y: 40 };
const hit = { ...target, point };
const mismatch = { failureKind: 'stale-target', failureCode: 'hit-test-target-mismatch' };
test('hits use only the last verified tree generation and its live guest', async () => {
  const fixture = createLifecycleFixture({ guestStartTimes: ['first', 'first', 'second'] });
  const manager = new SnapshotBridgeManager(fixture.host);
  try {
    await assert.rejects(manager.hitTest(hit, limits), mismatch);
    assert.equal(fixture.processes.length, 0);
    await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });
    await assert.rejects(manager.hitTest({ ...hit, generation: 'other' }, limits), mismatch);
    await assert.rejects(manager.hitTest({ ...hit, pid: target.pid + 1 }, limits), mismatch);
    assert.equal((await manager.hitTest(hit, limits))?.node.label, 'Buy');
    await assert.rejects(manager.hitTest(hit, limits), mismatch);
    const requests = fixture.sockets[0]!.requests;
    assert.deepEqual(
      requests.map((r) => r.verb),
      ['describe', 'hitTest', 'hitTest'],
    );
    assert.equal(requests[1]!.expectedProcessStartTime, 'first');
    assert.equal(requests[1]!.x, point.x);
    assert.equal(requests[1]!.y, point.y);
    assert.equal(fixture.processes.length, 1);
  } finally {
    await manager.close();
  }
  await assert.rejects(manager.hitTest(hit, limits), { failureCode: 'source-closed' });
});
test('a tree with no guest process start time cannot authorize input', async () => {
  const fixture = createLifecycleFixture();
  const manager = new SnapshotBridgeManager(fixture.host);
  try {
    await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });
    await assert.rejects(manager.hitTest(hit, limits), mismatch);
    assert.equal(fixture.sockets[0]!.writes, 1);
  } finally {
    await manager.close();
  }
});
