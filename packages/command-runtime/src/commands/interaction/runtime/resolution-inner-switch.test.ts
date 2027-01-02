import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceBackend } from '@agent-device/contracts/backend';
import type { Point, RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import type { AppError } from '@agent-device/kernel/errors';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { createInteractionDevice } from './__tests__/test-utils/index.ts';
import {
  pressDevice,
  runnerSnapshot,
  runnerTree,
  simulatorSnapshot,
  type Shape,
} from './ios-press-tree.fixtures.ts';
import { ref, selector } from './selector-read-utils.ts';

const SCREEN: Rect = { x: 0, y: 0, width: 402, height: 874 };
const ROW: Rect = { x: 16, y: 97, width: 370, height: 56 };
const SWITCH: Rect = { x: 309, y: 111, width: 63, height: 28 };
const ON_SWITCH = { x: 341, y: 125 };
const ROW_CENTER = { x: 201, y: 125 };

type SwitchShape = Shape & Pick<RawSnapshotNode, 'identifier' | 'value'>;

function listTree(shapes: readonly SwitchShape[]): RawSnapshotNode[] {
  return runnerTree([
    { type: 'Application', label: 'App', rect: SCREEN },
    { type: 'CollectionView', rect: SCREEN, parent: 0 },
    { type: 'Cell', label: 'Wi-Fi', rect: ROW, parent: 1 },
    ...shapes,
  ]);
}

// What iOS 27.0 reports for `Toggle("Wi-Fi", isOn: $on)` in a list: XCTest names the inner switch by
// its value, the simulator's accessibility tree does not name it.
function toggle(inner: Partial<SwitchShape> = { label: '0' }): SwitchShape[] {
  return [
    { type: 'Switch', label: 'Wi-Fi', identifier: 'wifi', value: '0', rect: ROW, parent: 2 },
    { type: 'Switch', value: '0', rect: SWITCH, parent: 3, ...inner },
  ];
}

async function pressPoint(nodes: RawSnapshotNode[], id = 'wifi') {
  const { device, taps } = pressDevice(nodes);
  await device.interactions.press(selector(`id=${id}`), { session: 'default' });
  return taps[0];
}

const ROUTES = [
  { route: 'XCTest', present: runnerSnapshot, tree: listTree(toggle()) },
  { route: 'the simulator tree', present: simulatorSnapshot, tree: listTree(toggle({})) },
];

test.each(ROUTES)('a Toggle read through $route is tapped on its switch', async (entry) => {
  const nodes = entry.present(entry.tree);
  assert.deepEqual(await pressPoint(nodes), ON_SWITCH);
  const { device, nodes: refs, taps } = pressDevice(nodes);
  const target = refs.find((node) => node.identifier === 'wifi')!;
  await device.interactions.press(ref(`@${target.ref}`), { session: 'default' });
  assert.deepEqual(taps, [ON_SWITCH]);
});

test.each(ROUTES)(
  'a depth limit in $route that drops the switch keeps its place',
  async (entry) => {
    const nodes = entry.present(entry.tree, { depth: 3 });
    assert.equal(nodes.filter((node) => node.type === 'Switch').length, 1);
    assert.deepEqual(await pressPoint(nodes), ON_SWITCH);
  },
);

test('a Toggle in a scoped XCTest read keeps the place of its switch', async () => {
  assert.deepEqual(
    await pressPoint(runnerSnapshot(listTree(toggle()), { scope: 'Wi-Fi' })),
    ON_SWITCH,
  );
});

test.each(ROUTES)('a Toggle in $route as small as its switch still names it', async (entry) => {
  // The switch inside is 2 pt wider than the Toggle, so no point of the Toggle proves its name.
  const frame = { x: 309, y: 111, width: 61, height: 28 };
  const tree = listTree([
    { type: 'Switch', label: 'Wi-Fi', identifier: 'wifi', value: '0', rect: frame, parent: 2 },
    { type: 'Switch', value: '0', rect: SWITCH, parent: 3 },
  ]);
  const { device, nodes, taps } = pressDevice(entry.present(tree));
  const inner = nodes.find((node) => node.rect?.width === SWITCH.width)!;
  await assert.rejects(
    device.interactions.press(selector('id=wifi'), { session: 'default' }),
    ({ details }: AppError) => {
      assert.equal(details?.reason, 'covered_by_interactive_descendants');
      assert.deepEqual(details.competitorRefs, [`@${inner.ref}`]);
      assert.equal(details.dispatched, 'no');
      return true;
    },
  );
  assert.deepEqual(taps, []);
});

test.each(['Button', 'Link'])(
  'a %s in the label of a Toggle does not move the tap',
  async (type) => {
    const help = { x: 130, y: 113, width: 35, height: 24 };
    const nodes = simulatorSnapshot(
      listTree([...toggle({}), { type, label: 'Help', rect: help, parent: 3 }]),
    );
    assert.deepEqual(await pressPoint(nodes), ON_SWITCH);
  },
);

test('a Toggle that is partly scrolled out is tapped on the visible part of its switch', async () => {
  const visible = { ...SCREEN, y: 130, height: 744 };
  const tree = listTree(toggle({})).map((node) =>
    node.type === 'CollectionView' ? { ...node, rect: visible } : node,
  );
  const point = await pressPoint(simulatorSnapshot(tree));
  assert.equal(point?.x, ON_SWITCH.x);
  assert.ok(point && point.y >= visible.y && point.y < SWITCH.y + SWITCH.height);
});

test('a Toggle whose switch is scrolled out refuses the press and names the direction', async () => {
  const visible = { ...SCREEN, y: 143, height: 731 };
  const tree = listTree(toggle({})).map((node) =>
    node.type === 'CollectionView' ? { ...node, rect: visible } : node,
  );
  // The live read finds the row on screen, which says nothing about its switch.
  const { device, nodes, taps } = pressDevice(simulatorSnapshot(tree), {
    confirmOffscreenTargetVisible: async () => ROW,
  });
  const row = nodes.find((node) => node.identifier === 'wifi')!;
  assert.deepEqual(row.rect, { ...ROW, y: 143, height: 10 });
  await assert.rejects(device.interactions.press(selector('id=wifi'), { session: 'default' }), {
    details: {
      reason: 'offscreen_selector',
      scrollDirection: 'up',
      rect: { x: 310, y: 112, width: 61, height: 26 },
      selector: 'id=wifi',
      dispatched: 'no',
      viewport: visible,
      hint: 'Only a part of the row shows, without its switch. Scroll up until the switch shows, then take a fresh snapshot -i and retry.',
    },
  });
  await assert.rejects(
    device.interactions.click(ref(`@${row.ref}`), { session: 'default' }),
    ({ details }: AppError) =>
      details?.reason === 'offscreen_ref' &&
      details.scrollDirection === 'up' &&
      details.dispatched === 'no',
  );
  assert.deepEqual(taps, []);
});

test('a Toggle whose switch only touches the edge of the list refuses the press', async () => {
  const visible = { ...SCREEN, y: SWITCH.y + SWITCH.height, height: 735 };
  const tree = listTree(toggle({})).map((node) =>
    node.type === 'CollectionView' ? { ...node, rect: visible } : node,
  );
  const { device, taps } = pressDevice(simulatorSnapshot(tree));
  await assert.rejects(
    device.interactions.press(selector('id=wifi'), { session: 'default' }),
    ({ details }: AppError) =>
      details?.reason === 'offscreen_selector' &&
      details.scrollDirection === 'up' &&
      details.dispatched === 'no',
  );
  assert.deepEqual(taps, []);
});

test.each([
  { shows: 'nothing', cut: 0 },
  { shows: 'half a point', cut: 0.5 },
])('a scoped ref of a Toggle that shows $shows of its switch refuses', async ({ cut }) => {
  const visible = { ...SCREEN, y: SWITCH.y + SWITCH.height - cut, height: 735 };
  const tree = listTree(toggle({})).map((node) =>
    node.type === 'CollectionView' ? { ...node, rect: visible } : node,
  );
  const { device, nodes, taps } = pressDevice(simulatorSnapshot(tree, { scope: 'wifi' }));
  assert.equal(nodes[0]?.identifier, 'wifi');
  await assert.rejects(
    device.interactions.click(ref(`@${nodes[0].ref}`), { session: 'default' }),
    ({ details }: AppError) =>
      details?.reason === 'offscreen_ref' &&
      details.scrollDirection === 'up' &&
      details.dispatched === 'no',
  );
  assert.deepEqual(taps, []);
});

test('a live read that puts a row back on screen keeps the tap on its switch', async () => {
  const stale = listTree(toggle({})).map((node) =>
    node.index < 2 ? node : { ...node, rect: { ...node.rect!, y: node.rect!.y + 900 } },
  );
  const { device, taps } = pressDevice(simulatorSnapshot(stale, { raw: true }), {
    confirmOffscreenTargetVisible: async () => ROW,
  });
  await device.interactions.press(selector('id=wifi'), { session: 'default' });
  assert.deepEqual(taps, [ON_SWITCH]);
});

test('a Toggle over a floating bar is tapped on its switch, clear of the bar', async () => {
  const bar = { x: 28, y: 153, width: 346, height: 48 };
  const nodes = runnerSnapshot(
    listTree([
      ...toggle(),
      { type: 'Toolbar', label: 'Toolbar', rect: SCREEN, parent: 0 },
      { type: 'Other', label: 'Search', rect: bar, parent: 5 },
    ]),
  );
  assert.deepEqual(await pressPoint(nodes), { x: ON_SWITCH.x, y: 120 });
});

const NOT_ITS_SWITCH = [
  { name: 'a switch drawn outside the row', shapes: toggle({ rect: { ...SWITCH, y: 300 } }) },
  { name: 'a switch with a label of its own', shapes: toggle({ label: 'Roaming' }) },
  { name: 'a switch with an identifier of its own', shapes: toggle({ identifier: 'roaming' }) },
  {
    name: 'a row button that iOS reports as a switch around a Toggle',
    shapes: [
      ...toggle({ label: 'Roaming', identifier: 'roaming', rect: { ...SWITCH, width: 61 } }),
      { type: 'Switch', value: '0', rect: SWITCH, parent: 4 },
    ],
  },
];

test.each(NOT_ITS_SWITCH)('$name keeps the tap of the row off it', async ({ shapes }) => {
  assert.deepEqual(await pressPoint(simulatorSnapshot(listTree(shapes))), ROW_CENTER);
});

test('a long press on a Toggle stays in the middle of its row', async () => {
  const points: Point[] = [];
  const device = createInteractionDevice(
    makeSnapshotState(simulatorSnapshot(listTree(toggle({})))),
    {
      longPress: async (_context, point) => {
        points.push(point);
        return { ok: true };
      },
    },
  );
  await device.interactions.longPress(selector('id=wifi'), { session: 'default' });
  assert.deepEqual(points, [ROW_CENTER]);
});

type Probe = NonNullable<AgentDeviceBackend['probeTouchReceiver']>;

test('a press checks the row by name, then the switch by place', async () => {
  const checked: Array<Parameters<Probe>[1]> = [];
  const { device, taps } = pressDevice(simulatorSnapshot(listTree(toggle({}))), {
    probeTouchReceiver: async (_context, target) => {
      checked.push(target);
      return { kind: 'target' };
    },
  });
  await device.interactions.press(selector('id=wifi'), { session: 'default' });
  assert.deepEqual(
    checked.map(({ node, point }) => [node.type, node.identifier, node.label, node.rect, point]),
    [
      ['Switch', 'wifi', 'Wi-Fi', ROW, ROW_CENTER],
      ['Switch', undefined, undefined, SWITCH, ON_SWITCH],
    ],
  );
  assert.deepEqual(taps, [ON_SWITCH]);
});

test.each([
  { name: 'an old ref of a row that now shows another Toggle', covered: ROW_CENTER },
  { name: 'a Toggle with something over its switch', covered: ON_SWITCH },
])('$name is refused', async ({ covered }) => {
  const { device, nodes, taps } = pressDevice(simulatorSnapshot(listTree(toggle({}))), {
    probeTouchReceiver: async (_context, { point }) =>
      point.x === covered.x
        ? { kind: 'other', receiver: { type: 'Switch', label: 'Bluetooth', rect: ROW } }
        : { kind: 'target' },
  });
  const row = nodes.find((node) => node.identifier === 'wifi')!;
  await assert.rejects(
    device.interactions.press(ref(`@${row.ref}`), { session: 'default' }),
    ({ details }: AppError) => details?.reason === 'target_covered' && details.dispatched === 'no',
  );
  assert.deepEqual(taps, []);
});

test.each([
  { name: 'a held press', options: { holdMs: 800 }, point: ROW_CENTER },
  { name: 'a press with a hold of 0 ms', options: { holdMs: 0 }, point: ON_SWITCH },
  {
    name: 'a Maestro tap that runs through the runtime',
    options: { allowNonHittableCoordinateFallback: true },
    point: ROW_CENTER,
  },
])('$name on a Toggle goes to $point.x', async ({ options, point }) => {
  const { device, taps } = pressDevice(simulatorSnapshot(listTree(toggle({}))));
  await device.interactions.click(selector('id=wifi'), { session: 'default', ...options });
  assert.deepEqual(taps, [point]);
});

test.each([
  { name: 'the enclosing Toggle', change: {}, accepted: true },
  { name: 'an unverified stock Toggle', change: {}, verified: false, accepted: false },
  { name: 'a renamed Toggle', change: { label: 'New' }, accepted: true },
  { name: 'a Toggle read without its label', change: { label: undefined }, accepted: true },
  {
    name: 'a Toggle read without its identifier',
    change: { identifier: undefined, label: ' Wi-Fi ' },
    accepted: false,
  },
  {
    name: 'a renamed Toggle without an identifier',
    change: { identifier: undefined, label: 'New' },
    accepted: false,
  },
  {
    name: 'a Toggle without a name',
    change: { identifier: undefined, label: undefined },
    accepted: false,
  },
  { name: 'a padded identifier', change: { identifier: '  wifi\n' }, accepted: true },
  { name: 'another identifier', change: { identifier: 'other' }, accepted: false },
  { name: 'a shifted row', change: { rect: { ...ROW, y: ROW.y + 20 } }, accepted: false },
  { name: 'a covering button', change: { type: 'Button' }, accepted: false },
])(
  'the second hit on $name requires the same switch identity and frame',
  async ({ change, accepted, verified = true }) => {
    const receiver = { type: 'Switch', identifier: 'wifi', label: 'Wi-Fi', rect: ROW, ...change };
    const { device, taps } = pressDevice(simulatorSnapshot(listTree(toggle({}))), {
      probeTouchReceiver: async (_context, { point }) =>
        point.x === ROW_CENTER.x
          ? { kind: 'target' }
          : {
              kind: 'other',
              receiver,
              ...(verified ? { innerSwitchVerified: true as const } : {}),
            },
    });
    const result = device.interactions.press(selector('id=wifi'), { session: 'default' });
    if (accepted) await result;
    else
      await assert.rejects(
        result,
        ({ details }: AppError) =>
          details?.reason === 'target_covered' && details.dispatched === 'no',
      );
    assert.deepEqual(taps, accepted ? [ON_SWITCH] : []);
  },
);

test.each([
  { name: 'same row', change: {} },
  { name: 'different label', change: { label: 'Bluetooth' } },
  { name: 'new identifier', change: { identifier: 'overlay' } },
  { name: 'same label elsewhere', change: { rect: SWITCH } },
])('a label-only SwiftUI Toggle cannot prove an enclosing receiver ($name)', async ({ change }) => {
  const tree = listTree(toggle({}));
  const owner = { ...tree[3]!, role: 'SwiftUI.AccessibilityNode', identifier: undefined };
  tree[3] = owner;
  const { device, nodes, taps } = pressDevice(simulatorSnapshot(tree), {
    probeTouchReceiver: async (_context, { point }) =>
      point.x === ROW_CENTER.x
        ? { kind: 'target' }
        : { kind: 'other', receiver: { type: 'Switch', label: 'Wi-Fi', rect: ROW, ...change } },
  });
  const row = nodes.find((n) => n.type === 'Switch' && n.label === 'Wi-Fi')!;
  const result = device.interactions.press(ref(`@${row.ref}`), { session: 'default' });
  await assert.rejects(
    result,
    ({ details }: AppError) => details?.reason === 'target_covered' && details.dispatched === 'no',
  );
  assert.deepEqual(taps, []);
});
