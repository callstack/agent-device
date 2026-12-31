import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SnapshotBridgeManager } from './lifecycle.ts';
import {
  limits,
  target,
  bridge,
  deadline,
  installTimerOrderedTime,
  createLifecycleFixture,
} from './lifecycle.fixtures.ts';

installTimerOrderedTime();

test('a guest identity probe requires the learned generation and exact process start', async () => {
  const fixture = createLifecycleFixture({ guestStartTimes: ['a', 'a', 'b', undefined] });
  const manager = new SnapshotBridgeManager(fixture.host);
  const check = (current = target) =>
    manager.matchesProcess(
      { simulator: target.simulator, bridge, limits, deadline: deadline() },
      current,
    );
  try {
    assert.equal(await check(), undefined);
    assert.equal(fixture.processes.length, 0);
    await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });
    assert.equal(await check({ ...target, generation: 'other' }), undefined);
    assert.equal(await check(), true);
    assert.equal(await check(), false);
    assert.equal(await check(), false);
  } finally {
    await manager.close();
  }
});
