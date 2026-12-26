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

test('a press that reaches a named element inside the target names the change that moves it', async () => {
  // The decorative-child shape of #5378: the target's own content carries an identifier.
  const content = {
    identifier: 'increment-content',
    rect: { x: 28, y: 614, width: 346, height: 44 },
  };
  const { device, taps } = createPressDevice({ kind: 'other', receiver: content });

  await assert.rejects(device.interactions.press(refOf('Increment')), (error: unknown) => {
    const details = detailsOf(error);
    assert.equal(details?.reason, INTERACTION_ERROR_REASONS.targetCovered.reason);
    assert.equal(details?.dispatched, 'no');
    assert.match(
      String(details?.hint),
      /^Covered by the element "increment-content" at \(28, 614 346x44\), which lies inside the target's own frame/,
    );
    return true;
  });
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

const PICKER_CANVAS_RECT = { x: 0, y: 72, width: 440, height: 884 };
const PICKER_LAYOUT_RECT = { x: 0, y: 154, width: 440, height: 621 };
const PHOTO_CELL_RECT = { x: 0, y: 335, width: 146, height: 146 };

const PICKER_TREE = makeSnapshotState([
  {
    index: 0,
    depth: 0,
    type: 'Application',
    label: 'App',
    rect: { x: 0, y: 0, width: 440, height: 956 },
  },
  {
    index: 1,
    depth: 1,
    parentIndex: 0,
    type: 'Other',
    identifier: 'photos_layout',
    rect: PICKER_LAYOUT_RECT,
    hittable: true,
  },
  {
    index: 2,
    depth: 2,
    parentIndex: 1,
    type: 'Image',
    identifier: 'PXGGridLayout-Info',
    label: 'Photo, 20 December, 11:00',
    rect: PHOTO_CELL_RECT,
    hittable: true,
  },
]);

test('admits a named target when the hit canvas backs its virtualContainer ancestor', async () => {
  const { device, taps } = createPressDevice(
    {
      kind: 'other',
      receiver: {
        rect: PICKER_CANVAS_RECT,
        virtualContainer: { identifier: 'photos_layout', rect: PICKER_LAYOUT_RECT },
      },
    },
    PICKER_TREE,
  );

  await device.interactions.press(ref(`@${PICKER_TREE.nodes[2]!.ref}`));

  assert.deepEqual(taps, [{ x: 73, y: 408 }]);
});

test('refuses unnamed full-width covers, mismatched virtual containers, named receivers, and nested controls', async () => {
  const cases = [
    {
      name: 'no virtualContainer (unnamed UIView cover)',
      snapshot: PICKER_TREE,
      targetIndex: 2,
      receiver: { rect: PICKER_CANVAS_RECT },
    },
    {
      name: 'unrelated virtualContainer identifier',
      snapshot: PICKER_TREE,
      targetIndex: 2,
      receiver: {
        rect: PICKER_CANVAS_RECT,
        virtualContainer: { identifier: 'other_layout', rect: PICKER_LAYOUT_RECT },
      },
    },
    {
      name: 'mismatched virtualContainer rect',
      snapshot: PICKER_TREE,
      targetIndex: 2,
      receiver: {
        rect: PICKER_CANVAS_RECT,
        virtualContainer: {
          identifier: 'photos_layout',
          rect: { x: 0, y: 200, width: 440, height: 500 },
        },
      },
    },
    {
      name: 'named receiver canvas',
      snapshot: PICKER_TREE,
      targetIndex: 2,
      receiver: {
        identifier: 'overlay_canvas',
        rect: PICKER_CANVAS_RECT,
        virtualContainer: { identifier: 'photos_layout', rect: PICKER_LAYOUT_RECT },
      },
    },
    {
      name: 'nested touch control',
      snapshot: makeSnapshotState([
        { index: 0, depth: 0, type: 'Application', rect: { x: 0, y: 0, width: 440, height: 956 } },
        {
          index: 1,
          depth: 1,
          parentIndex: 0,
          type: 'Cell',
          identifier: 'photos_layout',
          rect: PICKER_LAYOUT_RECT,
          hittable: true,
        },
        {
          index: 2,
          depth: 2,
          parentIndex: 1,
          type: 'Button',
          label: 'Delete',
          rect: PHOTO_CELL_RECT,
          hittable: true,
        },
      ]),
      targetIndex: 2,
      receiver: {
        rect: PICKER_CANVAS_RECT,
        virtualContainer: { identifier: 'photos_layout', rect: PICKER_LAYOUT_RECT },
      },
    },
  ];

  for (const c of cases) {
    const { device, taps } = createPressDevice({ kind: 'other', receiver: c.receiver }, c.snapshot);
    await assert.rejects(
      device.interactions.press(ref(`@${c.snapshot.nodes[c.targetIndex]!.ref}`)),
      (error: unknown) => {
        const details = detailsOf(error);
        assert.equal(details?.dispatched, 'no', c.name);
        return true;
      },
      c.name,
    );
    assert.deepEqual(taps, [], c.name);
  }
});

test('admits a non-nested TabBar item when receiver matches a non-overlapping TabBar sibling', async () => {
  const tabBarRect = { x: 0, y: 791, width: 402, height: 83 };
  const homeRect = { x: 25, y: 795, width: 99, height: 54 };
  const calendarRect = { x: 117, y: 795, width: 98, height: 54 };
  const actionRect = { x: 319, y: 791, width: 62, height: 62 };

  const tabBarTree = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      label: 'App',
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    node(1, 'TabBar', 'Tab Bar', tabBarRect),
    { ...node(2, 'Button', 'Home', homeRect), depth: 2, parentIndex: 1 },
    { index: 3, depth: 2, parentIndex: 1, type: 'Other', rect: calendarRect },
    {
      ...node(4, 'Button', 'Calendar', calendarRect),
      depth: 3,
      parentIndex: 3,
      role: '_UITabButton',
    },
    { ...node(5, 'Button', 'Action', actionRect), depth: 2, parentIndex: 1, role: '_UITabButton' },
    {
      ...node(6, 'Button', 'IdentifiedAction', { x: 240, y: 791, width: 60, height: 62 }),
      depth: 2,
      parentIndex: 1,
      identifier: 'tab.action',
    },
  ]);

  const positiveCases = [
    {
      name: 'exact prominent sibling receiver',
      receiver: { label: 'Action', rect: actionRect },
    },
    {
      name: 'drifted sibling rect and whitespace-normalized label',
      receiver: { label: ' Action ', rect: { ...actionRect, x: actionRect.x + 1 } },
    },
    {
      name: 'identified sibling receiver without label',
      receiver: { identifier: 'tab.action', rect: { x: 240, y: 791, width: 60, height: 62 } },
    },
  ];

  for (const c of positiveCases) {
    const { device, taps } = createPressDevice({ kind: 'other', receiver: c.receiver }, tabBarTree);
    await device.interactions.press(ref(`@${tabBarTree.nodes[4]!.ref}`));
    assert.deepEqual(taps, [{ x: 166, y: 822 }], c.name);
  }
});

test('refuses TabBar presses when receiver is a real cover, mismatched sibling, or nested control', async () => {
  const tabBarRect = { x: 0, y: 791, width: 402, height: 83 };
  const otherTabBarRect = { x: 0, y: 120, width: 402, height: 60 };
  const homeRect = { x: 25, y: 795, width: 99, height: 54 };
  const calendarRect = { x: 117, y: 795, width: 98, height: 54 };
  const actionRect = { x: 319, y: 791, width: 62, height: 62 };

  const baseTree = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      label: 'App',
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    node(1, 'TabBar', 'Tab Bar', tabBarRect),
    { ...node(2, 'Button', 'Home', homeRect), depth: 2, parentIndex: 1 },
    { ...node(3, 'Button', 'Calendar', calendarRect), depth: 2, parentIndex: 1 },
    { ...node(4, 'Button', 'Action', actionRect), depth: 2, parentIndex: 1 },
    {
      ...node(5, 'Button', 'Identified', { x: 240, y: 791, width: 60, height: 62 }),
      depth: 2,
      parentIndex: 1,
      identifier: 'tab.action',
    },
    {
      ...node(6, 'StaticText', '3', { x: 90, y: 796, width: 14, height: 14 }),
      depth: 2,
      parentIndex: 1,
    },
    {
      ...node(7, 'Button', 'NestedBadge', { x: 80, y: 800, width: 20, height: 20 }),
      depth: 3,
      parentIndex: 2,
    },
    node(8, 'TabBar', 'Secondary Bar', otherTabBarRect),
    {
      ...node(9, 'Button', 'ForeignTab', { x: 20, y: 120, width: 80, height: 44 }),
      depth: 2,
      parentIndex: 8,
    },
    node(10, 'Button', 'Outside', { x: 20, y: 220, width: 100, height: 44 }),
  ]);

  const overlappingSiblingTree = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      label: 'App',
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    node(1, 'TabBar', 'Tab Bar', tabBarRect),
    { ...node(2, 'Button', 'Calendar', calendarRect), depth: 2, parentIndex: 1 },
    {
      ...node(3, 'Button', 'Action', { x: 160, y: 791, width: 80, height: 62 }),
      depth: 2,
      parentIndex: 1,
    },
  ]);

  const negativeCases: Array<{
    name: string;
    snapshot: typeof baseTree;
    targetIndex: number;
    receiver: { identifier?: string; label?: string; rect: NonNullable<SnapshotNode['rect']> };
    reason: string;
  }> = [
    {
      name: 'real overlay covering tap point',
      snapshot: baseTree,
      targetIndex: 3,
      receiver: { label: 'Saving', rect: { x: 100, y: 780, width: 200, height: 60 } },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'overlay carrying sibling label over tap point',
      snapshot: baseTree,
      targetIndex: 3,
      receiver: { label: 'Action', rect: calendarRect },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'sibling whose frame actually overlaps tap point',
      snapshot: overlappingSiblingTree,
      targetIndex: 2,
      receiver: { label: 'Action', rect: { x: 160, y: 791, width: 80, height: 62 } },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'unnamed cover at sibling rect',
      snapshot: baseTree,
      targetIndex: 3,
      receiver: { rect: actionRect },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'foreign identifier on sibling rect',
      snapshot: baseTree,
      targetIndex: 3,
      receiver: { identifier: 'badge.cover', label: 'Action', rect: actionRect },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'unidentified hit for identified sibling',
      snapshot: baseTree,
      targetIndex: 3,
      receiver: { label: 'Identified', rect: { x: 240, y: 791, width: 60, height: 62 } },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'item under a different TabBar ancestor',
      snapshot: baseTree,
      targetIndex: 3,
      receiver: { label: 'ForeignTab', rect: { x: 20, y: 120, width: 80, height: 44 } },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'non-item StaticText inside TabBar',
      snapshot: baseTree,
      targetIndex: 6,
      receiver: { label: 'Action', rect: actionRect },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'non-TabBar button outside TabBar',
      snapshot: baseTree,
      targetIndex: 10,
      receiver: { label: 'Action', rect: actionRect },
      reason: INTERACTION_ERROR_REASONS.targetCovered.reason,
    },
    {
      name: 'nested control inside TabBar item',
      snapshot: baseTree,
      targetIndex: 7,
      receiver: { label: 'Action', rect: actionRect },
      reason: INTERACTION_ERROR_REASONS.targetNotHittable.reason,
    },
  ];

  for (const c of negativeCases) {
    const { device, taps } = createPressDevice({ kind: 'other', receiver: c.receiver }, c.snapshot);
    await assert.rejects(
      device.interactions.press(ref(`@${c.snapshot.nodes[c.targetIndex]!.ref}`)),
      (error: unknown) => {
        const details = detailsOf(error);
        assert.equal(details?.reason, c.reason, c.name);
        assert.equal(details?.dispatched, 'no', c.name);
        return true;
      },
      c.name,
    );
    assert.deepEqual(taps, [], c.name);
  }
});
