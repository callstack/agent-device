import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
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

test('a request that outlives its own short limit ends there and leaves the next one a bridge', async () => {
  const behavior = { responseDelayMs: 0 };
  const fixture = createLifecycleFixture(behavior);
  const manager = new SnapshotBridgeManager(fixture.host);
  const request = (timeoutMs: number) =>
    manager.request({
      target,
      bridge,
      limits: { ...limits, maxDurationMs: timeoutMs },
      maxDepth: 10,
      deadline: deadline(undefined, timeoutMs),
    });
  behavior.responseDelayMs = 5_000;
  await request(6_000);

  const startedAt = Date.now();
  await assert.rejects(
    request(500),
    (error: unknown) =>
      error instanceof SnapshotSourceError &&
      error.failureKind === 'timeout' &&
      error.failureCode === 'bridge-request-deadline',
  );
  assert.equal(Date.now() - startedAt, 500);
  assert.deepEqual(fixture.processes[0]?.signals, ['SIGTERM']);

  behavior.responseDelayMs = 0;
  await request(500);
  assert.equal(fixture.processes.length, 2);
  await manager.close();
});
