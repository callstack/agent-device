import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
import { SnapshotBridgeManager } from './lifecycle.ts';
import {
  bridge,
  createLifecycleFixture,
  deadline,
  installTimerOrderedTime,
  isClosedSourceFailure,
  limits,
  target,
} from './lifecycle.fixtures.ts';

installTimerOrderedTime();

const ownerRead = () => ({ simulator: target.simulator, bridge, limits, deadline: deadline() });

test('a foreground-owner read reuses the simulator bridge and names the owner pid', async () => {
  const fixture = createLifecycleFixture();
  const manager = new SnapshotBridgeManager(fixture.host);

  const owner = await manager.readForegroundOwner(ownerRead());
  await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });

  assert.deepEqual(owner, { pid: target.pid, windowGeometry: 'fullScreen' });
  assert.equal(fixture.processes.length, 1);
  assert.deepEqual(
    fixture.sockets[0]!.requests.map((request) => request.verb),
    ['foregroundOwner', 'describe'],
  );
  await manager.close();
});

test('a foreground-owner refusal keeps its typed failure', async () => {
  const fixture = createLifecycleFixture({ responseErrorKind: 'unsupported' });
  const manager = new SnapshotBridgeManager(fixture.host);

  await assert.rejects(
    manager.readForegroundOwner(ownerRead()),
    (error: unknown) =>
      error instanceof SnapshotSourceError &&
      error.failureKind === 'unsupported' &&
      error.failureCode === 'fixture-error',
  );
  await manager.close();
});

test('a closed manager refuses a foreground-owner read without starting a bridge', async () => {
  const fixture = createLifecycleFixture();
  const manager = new SnapshotBridgeManager(fixture.host);
  await manager.close();

  await assert.rejects(manager.readForegroundOwner(ownerRead()), isClosedSourceFailure);
  assert.equal(fixture.processes.length, 0);
});

test('concurrent launch preparations share one guest and leave ownership to the first read', async () => {
  const fixture = createLifecycleFixture();
  const manager = new SnapshotBridgeManager(fixture.host);
  await Promise.all([manager.prepare(ownerRead()), manager.prepare(ownerRead())]);
  assert.equal(fixture.processes.length, 1);
  assert.equal(fixture.sockets[0]!.requests.length, 0);
  await manager.request({ target, bridge, limits, maxDepth: 10, deadline: deadline() });
  assert.equal(fixture.processes.length, 1);
  assert.deepEqual(
    fixture.sockets[0]!.requests.map((request) => request.verb),
    ['describe'],
  );
  await manager.close();
  await assert.rejects(manager.prepare(ownerRead()), isClosedSourceFailure);
});
