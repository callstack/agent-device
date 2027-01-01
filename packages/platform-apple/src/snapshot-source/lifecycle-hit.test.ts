import assert from 'node:assert/strict';
import { IOS_SYSTEM_SURFACE_HOSTS } from '@agent-device/contracts/ios-system-surface';
import { test } from 'vitest';
import { simulatorAddressFor } from '../core/simctl.ts';
import { SnapshotBridgeManager } from './lifecycle.ts';
import {
  bridge,
  createLifecycleFixture,
  deadline,
  installTimerOrderedTime,
  limits,
  simulatorDevice,
  target,
} from './lifecycle.fixtures.ts';

installTimerOrderedTime();
const point = { x: 25, y: 40 };
const otherSet = simulatorAddressFor({ ...simulatorDevice, simulatorSetPath: '/tmp/other' });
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
    await assert.rejects(manager.hitTest({ ...hit, simulator: otherSet }, limits), mismatch);
    assert.equal((await manager.hitTest(hit, limits))?.node.label, 'Buy');
    await assert.rejects(manager.hitTest(hit, limits), mismatch);
    const requests = fixture.sockets[0]!.requests;
    assert.deepEqual(
      requests.map((r) => r.verb),
      ['describe', 'hitTest', 'hitTest'],
    );
    assert.equal(requests[1]!.expectedProcessStartTime, 'first');
    assert.equal(requests[1]!.simulatorUdid, target.simulator.udid);
    assert.deepEqual(
      requests[1]!.surfaceHostExecutables,
      IOS_SYSTEM_SURFACE_HOSTS.map((host) => host.processExecutable),
    );
    assert.equal(requests[1]!.x, point.x);
    assert.equal(requests[1]!.y, point.y);
    assert.equal(fixture.processes.length, 1);
  } finally {
    await manager.close();
  }
  await assert.rejects(manager.hitTest(hit, limits), { failureCode: 'source-closed' });
});

test('an empty point returns null and leaves the verified guest ready for the next hit', async () => {
  const fixture = createLifecycleFixture({ guestStartTimes: ['first', 'first', 'first'] });
  const manager = new SnapshotBridgeManager(fixture.host);
  try {
    await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });
    assert.equal(await manager.hitTest({ ...hit, point: { x: 150, y: 40 } }, limits), null);
    assert.equal((await manager.hitTest(hit, limits))?.node.label, 'Buy');
    assert.equal(fixture.sockets.length, 1);
    assert.equal(fixture.sockets[0]!.writes, 3);
  } finally {
    await manager.close();
  }
});

test('a tree with no guest process start time cannot authorize a point read', async () => {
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

test('identical device IDs in different simulator sets keep separate guests and proofs', async () => {
  const fixture = createLifecycleFixture({ guestStartTimes: ['one', 'two', 'one', 'two'] });
  const manager = new SnapshotBridgeManager(fixture.host);
  try {
    for (const simulator of [target.simulator, otherSet]) {
      await manager.request({
        target: { ...target, simulator },
        bridge,
        limits,
        maxDepth: 10,
        deadline: deadline(),
      });
    }
    assert.deepEqual(fixture.startedTargets, [target.simulator, otherSet]);
    assert.notEqual(fixture.socketPaths[0], fixture.socketPaths[1]);
    for (const simulator of [target.simulator, otherSet]) {
      await manager.hitTest({ ...hit, simulator }, limits);
    }
    assert.deepEqual(
      fixture.sockets.map((s) => s.requests[1]?.expectedProcessStartTime),
      ['one', 'two'],
    );
  } finally {
    await manager.close();
  }
});

test('after a refused point read the next request reconnects to the same verified guest', async () => {
  const fixture = createLifecycleFixture({ guestStartTimes: ['first', undefined, 'first'] });
  const manager = new SnapshotBridgeManager(fixture.host);
  try {
    await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });
    await assert.rejects(manager.hitTest(hit, limits), mismatch);
    assert.equal(fixture.sockets[0]!.destroyed, true);
    assert.equal((await manager.hitTest(hit, limits))?.node.label, 'Buy');
    assert.equal(fixture.processes.length, 1);
    assert.deepEqual(
      fixture.sockets.map((socket) => socket.writes),
      [2, 1],
    );
  } finally {
    await manager.close();
  }
});
