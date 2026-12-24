import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import type { Point, RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import {
  presentIosRunnerSnapshot,
  presentIosSnapshot,
} from '@agent-device/capture-kit/ios-snapshot-engine';
import {
  buildIosSnapshotPresentationKey,
  createIosSnapshotRequest,
  deriveIosCaptureHint,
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

/** The runner's answer to a snapshot request: a cut one carries the whole tree beside it. */
function runnerSnapshot(
  tree: RawSnapshotNode[],
  options: { scope?: string; depth?: number; full?: boolean } = {},
) {
  const request = createIosSnapshotRequest({
    interactiveOnly: options.full !== true,
    scope: options.scope,
    depth: options.depth,
  });
  const isWhole = options.scope === undefined && options.depth === undefined;
  const nodes = isWhole ? tree : cutNodes(tree, options);
  return presentIosRunnerSnapshot(
    {
      stage: 'presented',
      presentation: {
        producer: 'apple-runner',
        intent: 'full',
        payload: { nodes, truncated: false },
        ...(isWhole ? {} : { qualityPayload: { nodes: tree, truncated: false, scope: null } }),
      },
      validation: {
        presentationKey: buildIosSnapshotPresentationKey(request),
        viewport: { kind: 'reported', rect: tree[0]!.rect! },
        hittability: { kind: 'available' },
        lineage: { targetId: 'phone' },
        residue: [],
      },
    },
    request,
  ).nodes;
}

function simulatorSnapshot(
  tree: RawSnapshotNode[],
  limits: { scope?: string; depth?: number } = {},
) {
  const request = createIosSnapshotRequest({ interactiveOnly: true, ...limits });
  return presentIosSnapshot(
    {
      stage: 'acquired',
      acquisition: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        nodes: tree,
        truncated: false,
        viewport: { kind: 'reported', rect: tree[0]!.rect! },
        hint: { ...deriveIosCaptureHint(request), acquisitionIntent: 'full' },
        lineage: { targetId: 'simulator' },
        residue: [],
      },
    },
    request,
  ).nodes;
}

function cutNodes(
  tree: RawSnapshotNode[],
  { scope, depth = Infinity }: { scope?: string; depth?: number },
): RawSnapshotNode[] {
  const start = scope === undefined ? 0 : tree.findIndex((node) => node.label === scope);
  const kept = new Map([[start, 0]]);
  for (const node of tree.slice(start + 1)) {
    if (kept.has(node.parentIndex!) && node.depth! - tree[start]!.depth! <= depth)
      kept.set(node.index, kept.size);
  }
  return [...kept].map(([from, index]) => {
    const { parentIndex, ...node } = tree[from]!;
    return {
      ...node,
      index,
      depth: node.depth! - tree[start]!.depth!,
      ...(index === 0 ? {} : { parentIndex: kept.get(parentIndex!) }),
    };
  });
}

function pressDevice(nodes: RawSnapshotNode[]) {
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

async function press(nodes: RawSnapshotNode[], label = 'General', jitterPx?: number) {
  const { device, taps } = pressDevice(nodes);
  const { warningReason, warning } = await device.interactions.press(selector(`label="${label}"`), {
    session: 'default',
    jitterPx,
  });
  assert.equal(taps.length, 1);
  assert.equal(warning !== undefined, warningReason !== undefined);
  return { point: taps[0]!, warningReason };
}

const BESIDE_BAR = 'floating_bar_may_take_touch';
const CLEAR_OF_BAR = { point: { x: 201, y: 765 }, warningReason: undefined };
const CENTER = { point: { x: 201, y: 781 }, warningReason: undefined };

test('a row over a floating search bar is pressed clear of the bar, whose container compaction drops', async () => {
  const nodes = runnerSnapshot(listTree(ROW, FLOATING_SEARCH));
  assert.equal(
    nodes.some((node) => node.type === 'Toolbar' || node.rect?.height === SEARCH_BAR.height),
    false,
  );
  assert.deepEqual(await press(nodes), CLEAR_OF_BAR);
  assert.deepEqual(
    await press(runnerSnapshot(listTree(ROW, FLOATING_SEARCH), { full: true })),
    CLEAR_OF_BAR,
  );
});

test.each(['List', 'General'])(
  'a ref from a snapshot scoped to %s keeps clear of the bar',
  async (scope) => {
    const { device, nodes, taps } = pressDevice(
      runnerSnapshot(listTree(ROW, FLOATING_SEARCH), { scope }),
    );
    assert.equal(
      nodes.some((node) => node.type === 'SearchField'),
      false,
    );
    const row = nodes.find((node) => node.label === 'General')!;
    await device.interactions.press(ref(`@${row.ref}`), { session: 'default' });
    assert.deepEqual(taps, [CLEAR_OF_BAR.point]);
  },
);

test('a simulator capture keeps the bar under a scope and a depth limit', async () => {
  const tree = listTree(ROW, FLOATING_SEARCH);
  for (const limits of [{}, { scope: 'List' }, { depth: 3 }]) {
    assert.deepEqual(await press(simulatorSnapshot(tree, limits)), CLEAR_OF_BAR);
  }
});

test('a row clear of the floating bar keeps its center', async () => {
  const row = { ...ROW, y: 616 };
  assert.deepEqual(await press(runnerSnapshot(listTree(row, FLOATING_SEARCH))), {
    point: { x: 201, y: 642 },
    warningReason: undefined,
  });
});

test('a row with no point clear of the floating bar is pressed at its center with a warning', async () => {
  const row = { ...ROW, y: 776, height: 20 };
  assert.deepEqual(await press(runnerSnapshot(listTree(row, FLOATING_SEARCH))), {
    point: { x: 201, y: 786 },
    warningReason: BESIDE_BAR,
  });
});

test.each([
  { name: 'inside the row', child: { x: 181, y: 756, width: 40, height: 12 } },
  { name: 'past the row edge', child: { x: 181, y: 754, width: 40, height: 14 } },
])('a press never steps onto a child control $name', async ({ child }) => {
  const [host, ...bar] = FLOATING_SEARCH;
  const tree = listTree(ROW, [
    { type: 'Button', label: 'Info', rect: child, parent: 3 },
    host!,
    ...bar.map((shape) => ({ ...shape, parent: shape.parent! + 1 })),
  ]);
  const expected = { ...CENTER, warningReason: BESIDE_BAR };
  assert.deepEqual(await press(runnerSnapshot(tree)), expected);
  assert.deepEqual(await press(runnerSnapshot(tree, { depth: 3 })), expected);
  assert.deepEqual(await press(simulatorSnapshot(tree)), expected);
  assert.deepEqual(await press(simulatorSnapshot(tree, { depth: 3 })), expected);
});

test('a press never steps onto the sibling of a same-frame button it was promoted to', async () => {
  const cell = { x: 16, y: 729, width: 370, height: 88 };
  const [host, ...bar] = FLOATING_SEARCH;
  const tree = listTree(cell, [
    { type: 'Button', label: 'Open', rect: cell, parent: 3 },
    { type: 'Button', label: 'Info', rect: { x: 181, y: 731, width: 40, height: 38 }, parent: 3 },
    host!,
    ...bar.map((shape) => ({ ...shape, parent: shape.parent! + 2 })),
  ]);
  const expected = { point: { x: 201, y: 773 }, warningReason: BESIDE_BAR };
  assert.deepEqual(await press(runnerSnapshot(tree)), expected);
  assert.deepEqual(await press(runnerSnapshot(tree, { scope: 'List' })), expected);
  assert.deepEqual(await press(simulatorSnapshot(tree)), expected);
  assert.deepEqual(await press(simulatorSnapshot(tree, { scope: 'List' })), expected);
});

test('fill beside the bar keeps both of its warnings', async () => {
  const snapshot = makeSnapshotState(
    runnerSnapshot(listTree({ ...ROW, y: 776, height: 20 }, FLOATING_SEARCH)),
  );
  const device = createInteractionDevice(snapshot, { fill: async () => ({ ok: true }) });
  const result = await device.interactions.fill(selector('label="General"'), 'text', {
    session: 'default',
  });
  assert.equal(result.warningReason, BESIDE_BAR);
  assert.match(
    result.warning ?? '',
    /attempting fill anyway\. A floating toolbar .*fresh snapshot -i/,
  );
});

test('jitter that can reach the bar area is disclosed', async () => {
  const nodes = runnerSnapshot(listTree(ROW, FLOATING_SEARCH));
  assert.deepEqual(await press(nodes, 'General', 20), {
    ...CLEAR_OF_BAR,
    warningReason: BESIDE_BAR,
  });
  const clearRow = runnerSnapshot(listTree({ ...ROW, y: 616 }, FLOATING_SEARCH));
  assert.equal((await press(clearRow, 'General', 20)).warningReason, undefined);
});

test('the search field in the floating bar keeps its center', async () => {
  assert.deepEqual(await press(runnerSnapshot(listTree(ROW, FLOATING_SEARCH)), 'Search'), {
    point: { x: 201, y: 822 },
    warningReason: undefined,
  });
});

test('a bar button that the navigation bar lists too is pressed as before', async () => {
  const sheet = new URL(
    '../../../../../../apple/snapshot-presentation/Tests/AlertSurfaceCorpus/iphone-duo-folded-settings-clear-history-sheet.json',
    import.meta.url,
  );
  const captured: Shape[] = JSON.parse(readFileSync(sheet, 'utf8')).plain.map(
    ({ type, label, rect, parentIndex }: RawSnapshotNode) => ({
      type,
      label,
      rect,
      parent: parentIndex,
    }),
  );
  const { device, nodes, taps } = pressDevice(simulatorSnapshot(runnerTree(captured)));
  const close = nodes.filter((node) => node.label === 'close');
  assert.ok(close.length > 0);
  for (const { ref: id } of close) {
    const result = await device.interactions.press(ref(`@${id}`), { session: 'default' });
    assert.equal(result.warningReason, undefined);
  }
  assert.deepEqual(
    taps,
    close.map(() => ({ x: 418, y: 186 })),
  );
});

test('a bar in a short pane, or in one toolbar host with the list, still counts', async () => {
  const pane = { x: 0, y: 694, width: 402, height: 180 };
  const inPane = FLOATING_SEARCH.map((shape, index) =>
    index === 0 ? { ...shape, rect: pane } : shape,
  );
  assert.deepEqual(await press(runnerSnapshot(listTree(ROW, inPane))), CLEAR_OF_BAR);

  const shared = runnerTree([
    { type: 'Application', label: 'Settings', rect: SCREEN },
    { type: 'Toolbar', label: 'Toolbar', rect: SCREEN, parent: 0 },
    { type: 'CollectionView', label: 'List', rect: SCREEN, parent: 1 },
    { type: 'Cell', label: 'General', rect: ROW, parent: 2 },
    { type: 'Other', label: 'Search', rect: SEARCH_BAR, parent: 1 },
  ]);
  assert.deepEqual(await press(runnerSnapshot(shared)), CLEAR_OF_BAR);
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
    name: 'a fixed toolbar with a scroller of its own',
    bar: [
      {
        type: 'Toolbar',
        label: 'Toolbar',
        rect: { x: 0, y: 798, width: 402, height: 76 },
        parent: 1,
      },
      {
        type: 'ScrollView',
        label: 'Tools',
        rect: { x: 0, y: 798, width: 402, height: 44 },
        parent: 4,
      },
      { type: 'Button', label: 'Edit', rect: { x: 28, y: 803, width: 67, height: 38 }, parent: 5 },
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
  assert.deepEqual(await press(runnerSnapshot(listTree(ROW, bar))), CENTER);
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
  assert.deepEqual(await press(runnerSnapshot(listTree(ROW, bar))), CENTER);
  const underAlpha = { x: 16, y: 755, width: 100, height: 52 };
  assert.deepEqual(await press(runnerSnapshot(listTree(underAlpha, bar))), {
    point: { x: 66, y: 765 },
    warningReason: undefined,
  });
});
