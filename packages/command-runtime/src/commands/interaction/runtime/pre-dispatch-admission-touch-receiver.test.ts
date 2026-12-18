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

function createPressDevice(
  verdict: TouchReceiverVerdict | (() => Promise<TouchReceiverVerdict>),
  snapshot = TREE,
) {
  const probes: TouchReceiverTarget[] = [];
  const taps: Point[] = [];
  const backend: AgentDeviceBackend = {
    platform: 'ios',
    captureSnapshot: async () => ({ snapshot }),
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
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot }]),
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
  assert.equal(probes.length, 1);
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

const SCROLL_FRAME = { x: 20, y: 100, width: 350, height: 400 };

function scrollTargetSnapshot(rect: NonNullable<SnapshotNode['rect']>, label = '') {
  return makeSnapshotState([
    { index: 0, depth: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    node(1, 'ScrollView', 'Items', SCROLL_FRAME),
    { ...node(2, 'Button', label, rect), depth: 2, parentIndex: 1 },
  ]);
}

test.each([
  { edge: 'bottom', rect: { x: 50, y: 480, width: 60, height: 20 } },
  { edge: 'right', rect: { x: 350, y: 180, width: 20, height: 32 } },
])(
  'an unconfirmed unnamed target at the $edge scroll edge gets a scroll recovery',
  async ({ rect }) => {
    const snapshot = scrollTargetSnapshot(rect);
    const { device, taps } = createPressDevice({ kind: 'unknown' }, snapshot);
    await assert.rejects(
      device.interactions.press(ref(`@${snapshot.nodes[2]!.ref}`)),
      (error: unknown) => {
        const details = detailsOf(error);
        assert.equal(details?.reason, INTERACTION_ERROR_REASONS.targetReceiverUnconfirmed.reason);
        assert.equal(details?.dispatched, 'no');
        assert.match(String(details?.hint), /scroll.*fully into view.*fresh snapshot -i/i);
        return true;
      },
    );
    assert.deepEqual(taps, []);
  },
);

test.each([
  { target: 'interior full-width row', label: '', rect: { ...SCROLL_FRAME, y: 220, height: 40 } },
  { target: 'named edge button', label: 'Save', rect: { x: 50, y: 480, width: 60, height: 20 } },
])('an unconfirmed $target keeps the ordinary recovery', async ({ label, rect }) => {
  const snapshot = scrollTargetSnapshot(rect, label);
  const { device, taps } = createPressDevice({ kind: 'unknown' }, snapshot);
  await assert.rejects(
    device.interactions.press(ref(`@${snapshot.nodes[2]!.ref}`)),
    (error: unknown) => {
      const details = detailsOf(error);
      assert.equal(details?.reason, INTERACTION_ERROR_REASONS.targetReceiverUnconfirmed.reason);
      assert.equal(details?.dispatched, 'no');
      assert.match(String(details?.hint), /^Take a fresh snapshot -i/);
      return true;
    },
  );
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

const FULL_RECT = { x: 0, y: 0, width: 402, height: 874 };
const HOST_RECT = { x: 0, y: 72, width: 402, height: 802 };
const PHOTO_RECT = { x: 0, y: 120, width: 134, height: 134 };

const hostNode = (
  index: number,
  parentIndex: number,
  depth: number,
  type: string,
  rect: SnapshotNode['rect'],
  extra: Partial<SnapshotNode> = {},
): SnapshotNode => ({ index, parentIndex, depth, type, rect, ...extra });
const hostTree = (nodes: SnapshotNode[]) =>
  makeSnapshotState([
    { index: 0, depth: 0, type: 'Application', rect: FULL_RECT },
    hostNode(1, 0, 1, 'Window', FULL_RECT),
    ...nodes,
  ]);
const hostPicker = (extra: SnapshotNode[] = []): SnapshotNode[] => [
  hostNode(2, 1, 2, 'Other', HOST_RECT),
  hostNode(3, 2, 3, 'Other', HOST_RECT, { identifier: 'photos_sectioned_layout' }),
  hostNode(4, 3, 4, 'Image', PHOTO_RECT, { label: 'Photo', hittable: true }),
  ...extra,
];

test('forwards only unnamed sub-viewport host ancestors to probeTouchReceiver', async () => {
  const snapshot = hostTree(hostPicker());
  const { device, probes } = createPressDevice({ kind: 'target' }, snapshot);
  await device.interactions.press(ref(`@${snapshot.nodes[4]!.ref}`));
  assert.deepEqual(probes[0]?.ancestors, [{ type: 'Other', rect: HOST_RECT }]);
});

test.each([
  [
    'full-viewport unnamed Other ancestor',
    [
      hostNode(2, 1, 2, 'Other', FULL_RECT),
      hostNode(
        3,
        2,
        3,
        'Button',
        { x: 24, y: 200, width: 120, height: 44 },
        { label: 'Save', hittable: true },
      ),
    ],
    3,
  ],
  [
    'unnamed Other ancestor with sibling sharing its rect',
    hostPicker([hostNode(5, 1, 2, 'Other', HOST_RECT, { hittable: true })]),
    4,
  ],
  [
    'nested touch control',
    [
      hostNode(2, 1, 2, 'Other', HOST_RECT),
      hostNode(
        3,
        2,
        3,
        'Button',
        { x: 294, y: 425, width: 88, height: 82 },
        { label: 'Delete Avocado', hittable: true },
      ),
      hostNode(
        4,
        2,
        3,
        'Cell',
        { x: 20, y: 425, width: 362, height: 82 },
        { label: 'Avocado', hittable: true },
      ),
    ],
    3,
  ],
] as const)('omits host ancestors for %s', async (_case, nodes, targetIndex) => {
  const snapshot = hostTree([...nodes]);
  const { device, probes } = createPressDevice({ kind: 'target' }, snapshot);
  await device.interactions.press(ref(`@${snapshot.nodes[targetIndex]!.ref}`));
  assert.equal(probes[0]?.ancestors, undefined);
});
