import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  AgentDeviceBackend,
  TouchReceiverTarget,
  TouchReceiverVerdict,
} from '@agent-device/contracts/backend';
import type { Point, SnapshotNode } from '@agent-device/kernel/snapshot';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { INTERACTION_ERROR_REASONS } from '@agent-device/selectors/interaction-error';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { createAgentDevice } from '../../../runtime.ts';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';
import { ref } from './selector-read-utils.ts';

// The pre-dispatch touch receiver read on the press route: what each verdict does, and what the
// read is asked. The verdict mapping of the iOS hit test has its own tests in the daemon.

function node(
  index: number,
  type: string,
  label: string,
  rect: SnapshotNode['rect'],
): SnapshotNode {
  return { index, depth: 1, parentIndex: 0, type, label, rect, hittable: true };
}

const TREE = makeSnapshotState([
  node(0, 'Application', 'App', { x: 0, y: 0, width: 402, height: 874 }),
  node(1, 'Button', 'Delete Avocado', { x: 294, y: 425, width: 88, height: 82 }),
  node(2, 'Cell', 'Avocado, 3 item, $4.50', { x: 20, y: 425, width: 362, height: 82 }),
  node(3, 'Button', 'Increment', { x: 20, y: 610, width: 362, height: 52 }),
]);

const OVERLAY = {
  identifier: 'settle-overlay-panel',
  rect: { x: 0, y: 0, width: 402, height: 874 },
};

function createPressDevice(verdict: TouchReceiverVerdict | (() => Promise<TouchReceiverVerdict>)) {
  const probes: TouchReceiverTarget[] = [];
  const taps: Point[] = [];
  const backend: AgentDeviceBackend = {
    platform: 'ios',
    captureSnapshot: async () => ({ snapshot: TREE }),
    probeTouchReceiver: async (_context, target) => {
      probes.push(target);
      return typeof verdict === 'function' ? await verdict() : verdict;
    },
    tap: async (_context, point) => {
      taps.push(point);
      return { ok: true };
    },
  };
  const device = createAgentDevice({
    backend,
    artifacts: createLocalArtifactAdapter(),
    sessions: createMemorySessionStore([{ name: 'default', snapshot: TREE }]),
    policy: localCommandPolicy(),
  });
  return { device, probes, taps };
}

function refOf(label: string) {
  const found = TREE.nodes.find((candidate) => candidate.label === label)!;
  return ref(`@${found.ref}`);
}

function detailsOf(error: unknown) {
  return (error as { details?: Record<string, unknown> }).details;
}

test('a press whose tap point reaches another element is refused as covered before any tap', async () => {
  const { device, probes, taps } = createPressDevice({ kind: 'other', receiver: OVERLAY });

  await assert.rejects(device.interactions.press(refOf('Increment')), (error: unknown) => {
    const details = detailsOf(error);
    assert.equal(details?.reason, INTERACTION_ERROR_REASONS.targetCovered.reason);
    assert.equal(details?.dispatched, 'no');
    assert.deepEqual(details?.coveredBy, {
      kind: 'element',
      label: 'settle-overlay-panel',
      rect: OVERLAY.rect,
    });
    assert.match(String(details?.hint), /^Covered by the element "settle-overlay-panel"/);
    return true;
  });
  assert.deepEqual(probes, [
    {
      node: TREE.nodes[3],
      point: { x: 201, y: 636 },
      nestedTouchControl: false,
    },
  ]);
  assert.deepEqual(taps, []);
});

test('a nested control whose tap point reaches another element is refused as not hittable', async () => {
  const { device, probes, taps } = createPressDevice({ kind: 'other', receiver: OVERLAY });

  await assert.rejects(device.interactions.press(refOf('Delete Avocado')), (error: unknown) => {
    const { message } = error as { message: string };
    const details = detailsOf(error);
    assert.equal(message, '"Delete Avocado" is not hittable: a tap would land on another element.');
    assert.equal(details?.reason, INTERACTION_ERROR_REASONS.targetNotHittable.reason);
    assert.equal(details?.dispatched, 'no');
    assert.equal(details?.coveredBy, undefined, 'the recovery is to reveal the control');
    return true;
  });
  assert.equal(probes[0]?.nestedTouchControl, true);
  assert.deepEqual(taps, []);
});

test('a press the read cannot confirm is refused as unconfirmed before any tap', async () => {
  const { device, taps } = createPressDevice({ kind: 'unknown' });

  await assert.rejects(device.interactions.press(refOf('Increment')), (error: unknown) => {
    const details = detailsOf(error);
    assert.equal(details?.reason, INTERACTION_ERROR_REASONS.targetReceiverUnconfirmed.reason);
    assert.equal(details?.dispatched, 'no');
    assert.deepEqual(details?.rect, TREE.nodes[3]?.rect);
    return true;
  });
  assert.deepEqual(taps, []);
});

for (const kind of ['target', 'inapplicable'] as const) {
  test(`a press the read answers ${kind} taps once`, async () => {
    const { device, probes, taps } = createPressDevice({ kind });

    await device.interactions.press(refOf('Increment'));

    assert.equal(probes.length, 1);
    assert.deepEqual(taps, [{ x: 201, y: 636 }]);
  });
}

test('a read that cancels the request refuses before any tap', async () => {
  const controller = new AbortController();
  const { device, taps } = createPressDevice(async () => {
    controller.abort();
    return { kind: 'target' };
  });

  await assert.rejects(
    device.interactions.press(refOf('Increment'), { signal: controller.signal }),
    (error: unknown) => {
      const details = detailsOf(error);
      assert.equal(details?.reason, 'request_canceled');
      assert.equal(details?.dispatched, 'no');
      return true;
    },
  );
  assert.deepEqual(taps, []);
});

test('the Maestro replay fallback keeps the touch receiver read out of a press', async () => {
  const { device, probes, taps } = createPressDevice({ kind: 'other', receiver: OVERLAY });

  await device.interactions.press(refOf('Increment'), {
    allowNonHittableCoordinateFallback: true,
  });

  assert.deepEqual(probes, []);
  assert.deepEqual(taps, [{ x: 201, y: 636 }]);
});
