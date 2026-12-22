import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type { Point, RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import { presentIosRunnerSnapshot } from '@agent-device/capture-kit/ios-snapshot-engine';
import {
  buildIosSnapshotPresentationKey,
  createIosSnapshotRequest,
} from '@agent-device/capture-kit/ios-snapshot-planning';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { createInteractionDevice } from './__tests__/test-utils/index.ts';
import { ref, selector } from './selector-read-utils.ts';

const SCREEN: Rect = { x: 0, y: 0, width: 402, height: 874 };
const ROW: Rect = { x: 16, y: 755, width: 370, height: 52 };
const SEARCH_BAR: Rect = { x: 28, y: 798, width: 346, height: 48 };

type Shape = Pick<RawSnapshotNode, 'type' | 'label' | 'rect'> & { parent?: number };

function runnerTree(shapes: readonly Shape[]): RawSnapshotNode[] {
  const nodes: RawSnapshotNode[] = [];
  for (const [index, { parent, ...shape }] of shapes.entries()) {
    const depth = parent === undefined ? 0 : (nodes[parent]!.depth ?? 0) + 1;
    nodes.push({
      index,
      depth,
      ...(parent === undefined ? {} : { parentIndex: parent }),
      ...shape,
      enabled: true,
      hittable: index > 0 && (shape.rect?.height ?? 0) > 0,
    });
  }
  return nodes;
}

// The ancestry the runner delivered for the Settings root on a physical iPhone 17 Pro, iOS 27.3.
function listTree(row: Rect, bar: readonly Shape[]): RawSnapshotNode[] {
  return runnerTree([
    { type: 'Application', label: 'Settings', rect: SCREEN },
    { type: 'Other', label: 'Settings', rect: SCREEN, parent: 0 },
    { type: 'CollectionView', label: 'List', rect: SCREEN, parent: 1 },
    { type: 'Cell', label: 'General', rect: row, parent: 2 },
    ...bar,
  ]);
}

const FLOATING_SEARCH: readonly Shape[] = [
  { type: 'Toolbar', label: 'Toolbar', rect: SCREEN, parent: 1 },
  { type: 'Other', label: 'Search', rect: { x: 0, y: 62, width: 0, height: 0 }, parent: 4 },
  { type: 'Other', label: 'Search', rect: SEARCH_BAR, parent: 5 },
  { type: 'Other', label: 'Search', rect: { x: 28, y: 808, width: 346, height: 28 }, parent: 6 },
  {
    type: 'SearchField',
    label: 'Search',
    rect: { x: 28, y: 808, width: 346, height: 28 },
    parent: 7,
  },
];

function pressDevice(tree: RawSnapshotNode[], interactiveOnly = true) {
  const request = createIosSnapshotRequest({ interactiveOnly });
  const { nodes } = presentIosRunnerSnapshot(
    {
      stage: 'presented',
      presentation: {
        producer: 'apple-runner',
        intent: 'full',
        payload: { nodes: tree, truncated: false },
      },
      validation: {
        presentationKey: buildIosSnapshotPresentationKey(request),
        viewport: { kind: 'reported', rect: SCREEN },
        hittability: { kind: 'available' },
        lineage: { targetId: 'phone' },
        residue: [],
      },
    },
    request,
  );
  const taps: Point[] = [];
  const snapshot = makeSnapshotState(nodes);
  const device = createInteractionDevice(snapshot, {
    tap: async (_context, point) => {
      taps.push(point);
      return { ok: true };
    },
  });
  return { device, nodes: snapshot.nodes, taps };
}

async function pressedPoint(tree: RawSnapshotNode[], label = 'General'): Promise<Point> {
  const { device, taps } = pressDevice(tree);
  await device.interactions.press(selector(`label="${label}"`), { session: 'default' });
  assert.equal(taps.length, 1);
  return taps[0]!;
}

test('a row over a floating search bar is pressed clear of the bar, whose container compaction drops', async () => {
  const { device, nodes, taps } = pressDevice(listTree(ROW, FLOATING_SEARCH));
  assert.equal(
    nodes.some((node) => node.type === 'Toolbar' || node.rect?.height === SEARCH_BAR.height),
    false,
  );

  await device.interactions.press(selector('label="General"'), { session: 'default' });
  const row = nodes.find((node) => node.label === 'General')!;
  await device.interactions.press(ref(`@${row.ref}`), { session: 'default' });

  assert.deepEqual(taps, [
    { x: 201, y: 774 },
    { x: 201, y: 774 },
  ]);
});

test('the full tree gives the same point as the compacted one', async () => {
  const { device, taps } = pressDevice(listTree(ROW, FLOATING_SEARCH), false);
  await device.interactions.press(selector('label="General"'), { session: 'default' });
  assert.deepEqual(taps, [{ x: 201, y: 774 }]);
});

test('a row clear of the floating bar keeps its center', async () => {
  const row = { ...ROW, y: 616 };
  assert.deepEqual(await pressedPoint(listTree(row, FLOATING_SEARCH)), { x: 201, y: 642 });
});

test('a row with no point clear of the floating bar refuses and says to scroll', async () => {
  const { device, taps } = pressDevice(listTree({ ...ROW, y: 776, height: 20 }, FLOATING_SEARCH));

  await assert.rejects(
    () => device.interactions.press(selector('label="General"'), { session: 'default' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.details?.reason, 'target_covered');
      assert.equal(error.details?.dispatched, 'no');
      assert.deepEqual(error.details?.coveredBy, {
        kind: 'toolbar',
        rect: SEARCH_BAR,
        persistentBar: true,
      });
      assert.match(String(error.details?.hint), /Scroll the target clear of it/);
      return true;
    },
  );
  assert.deepEqual(taps, []);
});

test('the search field in the floating bar keeps its center', async () => {
  assert.deepEqual(await pressedPoint(listTree(ROW, FLOATING_SEARCH), 'Search'), {
    x: 201,
    y: 822,
  });
});

test.each<{ name: string; bar: readonly Shape[] }>([
  {
    name: 'a tab bar',
    bar: [
      {
        type: 'TabBar',
        label: 'Tab Bar',
        rect: { x: 0, y: 791, width: 402, height: 83 },
        parent: 1,
      },
      { type: 'Button', label: 'One', rect: { x: 111, y: 795, width: 94, height: 54 }, parent: 4 },
      { type: 'Toolbar', label: 'Toolbar', rect: SCREEN, parent: 1 },
    ],
  },
  {
    name: 'a tab bar inside a floating toolbar host',
    bar: [
      { type: 'Toolbar', label: 'Toolbar', rect: SCREEN, parent: 1 },
      {
        type: 'TabBar',
        label: 'Tab Bar',
        rect: { x: 0, y: 791, width: 402, height: 83 },
        parent: 4,
      },
      { type: 'Button', label: 'One', rect: { x: 111, y: 795, width: 94, height: 54 }, parent: 5 },
    ],
  },
  {
    name: 'a toolbar that does not float',
    bar: [
      {
        type: 'Toolbar',
        label: 'Toolbar',
        rect: { x: 0, y: 798, width: 402, height: 76 },
        parent: 1,
      },
      { type: 'Button', label: 'Edit', rect: { x: 28, y: 803, width: 67, height: 38 }, parent: 4 },
    ],
  },
])('a row next to $name keeps its center', async ({ bar }) => {
  assert.deepEqual(await pressedPoint(listTree(ROW, bar)), { x: 201, y: 781 });
});

test('only the controls of a floating toolbar claim touches, not the gap between them', async () => {
  const button = (label: string, x: number, parent: number): Shape[] => [
    { type: 'Other', label, rect: { x, y: 798, width: 77, height: 48 }, parent: 4 },
    { type: 'Button', label, rect: { x: x + 5, y: 803, width: 67, height: 38 }, parent },
  ];
  const bar: Shape[] = [
    { type: 'Toolbar', label: 'Toolbar', rect: SCREEN, parent: 1 },
    ...button('Alpha', 28, 5),
    ...button('Beta', 297, 7),
  ];
  assert.deepEqual(await pressedPoint(listTree(ROW, bar)), { x: 201, y: 781 });
  const underAlpha = { x: 16, y: 755, width: 100, height: 52 };
  assert.deepEqual(await pressedPoint(listTree(underAlpha, bar)), { x: 66, y: 774 });
});

test('a row drawn after a floating bar, as in a sheet over it, keeps its center', async () => {
  const sheet: Shape[] = [
    ...FLOATING_SEARCH,
    { type: 'Table', label: 'Sheet', rect: { x: 0, y: 400, width: 402, height: 474 }, parent: 1 },
    { type: 'Cell', label: 'Sheet row', rect: ROW, parent: 9 },
  ];
  assert.deepEqual(await pressedPoint(listTree({ ...ROW, y: 100 }, sheet), 'Sheet row'), {
    x: 201,
    y: 781,
  });
});
