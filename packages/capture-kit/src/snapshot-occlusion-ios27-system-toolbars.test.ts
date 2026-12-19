import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import {
  createIosSnapshotRequest,
  deriveIosCaptureHint,
} from '@agent-device/capture-kit/ios-snapshot-planning';
import { presentIosSnapshot } from './ios-snapshot-engine/engine.ts';
import { annotateCoveredSnapshotNodes } from './snapshot-occlusion.ts';

// Captured on an iPhone 18 Pro simulator, iOS 27.0. `contactsNewContactInteractive` is the input the
// occlusion pass received for `snapshot -i` on Contacts > New Contact after typing a first name.
// `settingsGeneralRaw` is `snapshot --raw` on Settings > General, which the iOS engine projects,
// cut to the navigation bar, the first two rows, the toolbars, and their ancestors.
// `nestedNavigationSheetInteractive` is `snapshot -i` of a form sheet whose content hosts a nested
// native stack with a focused text field (#5240), captured on an iPhone 18 Pro simulator, iOS 27.0,
// from the reporter's sanitized paired capture: app labels, values, and identifiers are
// placeholders. Each navigation controller publishes one empty `_UIFloatingBarContainerView`, and
// the projection lists both as siblings of the root, the nested one between the sheet content and
// the sheet's own container. Trimmed to the sheet's subtree plus the keyboard surface roots: the
// keyboard keys and the assistant's prediction children carry no occlusion evidence, while the
// kept nodes' measured order, geometry, roles, and refs are unchanged.
type Captures = {
  contactsNewContactInteractive: RawSnapshotNode[];
  settingsGeneralRaw: RawSnapshotNode[];
  nestedNavigationSheetInteractive: RawSnapshotNode[];
};

function captures(): Captures {
  return JSON.parse(
    readFileSync(
      new URL('./snapshot-occlusion-ios27-system-toolbars.fixture.json', import.meta.url),
      'utf8',
    ),
  ) as Captures;
}

function coveredLabels(nodes: RawSnapshotNode[]): string[] {
  return annotateCoveredSnapshotNodes(nodes)
    .filter((candidate) => candidate.interactionBlocked === 'covered')
    .map((candidate) => candidate.label ?? candidate.type ?? '');
}

function nodeWithLabel(nodes: RawSnapshotNode[], label: string): RawSnapshotNode {
  const node = nodes.find((candidate) => candidate.label === label);
  assert.ok(node, label);
  return node;
}

test('the captured Contacts sheet keeps Done and its rows pressable under its own toolbars', () => {
  // The sheet's floating bar container encloses the sheet's navigation bar and table. The bar-height
  // passthrough toolbar listed before it encloses nothing, so it is not a presentation boundary, and
  // it is drawn inside the navigation bar, so it backs Done instead of covering it.
  assert.deepEqual(coveredLabels(captures().contactsNewContactInteractive), []);
});

test('a toolbar that extends past the navigation bar still covers Done', () => {
  const nodes = captures().contactsNewContactInteractive;
  const passthrough = nodes.find((candidate) => candidate.role === 'CNPassthroughToolbar');
  assert.ok(passthrough, 'CNPassthroughToolbar');
  passthrough.rect = { x: 0, y: 83, width: 402, height: 120 };

  assert.ok(coveredLabels(nodes).includes('Done'));
});

test('a menu inside the navigation bar still covers Done', () => {
  const nodes = captures().contactsNewContactInteractive;
  nodes.push({
    index: nodes.length,
    parentIndex: 0,
    depth: 1,
    type: 'Menu',
    label: 'More',
    rect: { x: 300, y: 80, width: 100, height: 50 },
    hittable: true,
  });

  assert.ok(coveredLabels(nodes).includes('Done'));
});

test('a bottom toolbar of the screen beneath an undimmed sheet keeps that screen covered', () => {
  const screen = { x: 0, y: 0, width: 402, height: 874 };
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: screen },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 0, width: 402, height: 791 },
    },
    {
      index: 2,
      parentIndex: 1,
      depth: 2,
      type: 'Button',
      label: 'Lower row',
      rect: { x: 16, y: 600, width: 370, height: 52 },
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: 'UIToolbar',
      rect: { x: 0, y: 791, width: 402, height: 49 },
    },
    {
      index: 4,
      parentIndex: 3,
      depth: 2,
      type: 'Button',
      label: 'Compose',
      rect: { x: 340, y: 796, width: 44, height: 40 },
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      label: 'Sheet',
      rect: { x: 0, y: 78, width: 402, height: 54 },
    },
    {
      index: 6,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 132, width: 402, height: 400 },
    },
    {
      index: 7,
      parentIndex: 6,
      depth: 2,
      type: 'Button',
      label: 'Sheet row',
      rect: { x: 16, y: 140, width: 370, height: 52 },
    },
    {
      index: 8,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Lower row'));
  assert.ok(covered.includes('Compose'));
  assert.ok(!covered.includes('Sheet row'));
});

test('the captured Settings screen keeps its rows pressable under its full-screen toolbars', () => {
  // The app node shares the back button's label. The projection keeps it as the viewport root, so
  // the full-screen toolbar containers under it are exempt and do not cover the rows.
  const request = createIosSnapshotRequest({ interactiveOnly: true });
  const hint = deriveIosCaptureHint(request);
  const presented = presentIosSnapshot(
    {
      stage: 'acquired',
      acquisition: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        hint: { ...hint, acquisitionIntent: 'full' },
        nodes: captures().settingsGeneralRaw,
        truncated: false,
        viewport: { kind: 'reported', rect: { x: 0, y: 0, width: 402, height: 874 } },
        lineage: { targetId: 'simulator-1', generation: 'generation-1' },
        residue: [],
      },
    },
    request,
  );

  nodeWithLabel(presented.nodes, 'About');
  assert.deepEqual(coveredLabels(presented.nodes), []);
  assert.equal(presented.nodes[0]?.label, 'Settings');
});

for (const order of ['inner first', 'outer first']) {
  function sheet() {
    const nodes = captures().nestedNavigationSheetInteractive;
    if (order === 'outer first') nodes.splice(17, 2, nodes[18]!, nodes[17]!);
    return nodes;
  }

  test(`the captured sheet keeps navigation and form controls reachable, ${order} (#5240, #5761)`, () => {
    const refs = ['e2', 'e3', 'e5', 'e9', 'e10', 'e12', 'e14', 'e17'];
    const nodes = annotateCoveredSnapshotNodes(sheet());
    const clear = nodes.filter((node) => !node.interactionBlocked).map((node) => node.ref);
    for (const ref of refs) assert.ok(clear.includes(ref), ref);
  });

  test.for([202, 203])(`underlay with sheet scroll at %i, ${order}`, (y) => {
    const nodes = sheet();
    const scroll = nodes[6]!;
    const rect = { x: 16, y: 145, width: 120, height: 44 };
    nodes.splice(
      1,
      0,
      { ...nodes[2]!, index: 33, ref: 'e34', parentIndex: 0, label: 'Upper', rect },
      { ...nodes[1]!, index: 30, ref: 'e31', label: 'Screen bar' },
      { ...nodes[6]!, index: 31, ref: 'e32' },
      { ...nodes[9]!, index: 32, ref: 'e33', parentIndex: 31, label: 'Screen button' },
    );
    scroll.rect = { ...scroll.rect!, y };
    const covered = coveredLabels(nodes);
    for (const label of ['Upper', 'Screen bar', 'Screen button'])
      assert.ok(covered.includes(label));
    assert.equal(covered.includes('Paste'), y !== 202);
    assert.equal(covered.includes('Cancel'), y !== 202);
  });

  test.for([17, 18])(`bar at %i conflicts with the form, ${order}`, (at) => {
    const nodes = sheet();
    const rect = { x: 0, y: at === 17 ? 180 : 220, width: 402, height: 44 };
    nodes.splice(at, 0, { ...nodes[1]!, index: 30, ref: 'e31', rect });
    const covered = coveredLabels(nodes);
    for (const label of ['Cancel', 'Title field', 'Paste'])
      assert.ok(covered.includes(label), label);
  });

  test.for(['host', 'button', 'field', 202, 203, 282])(`underlay %s, ${order}`, (kind) => {
    const nodes = sheet();
    const rect = { x: 0, y: 202, width: 402, height: 500 };
    if (kind === 'host') nodes.splice(6, 0, ...nodes.splice(17, 1));
    else {
      nodes[8]!.focused = kind === 'button';
      const source = nodes[kind === 'button' ? 9 : kind === 'field' ? 8 : 11]!;
      if (typeof kind === 'number') {
        nodes[6]!.rect = { ...rect, y: kind, height: 120 };
        nodes[8]!.rect = { ...nodes[8]!.rect!, y: kind + 48 };
        nodes.splice(7, 10, nodes[8]!);
      }
      const control = { ...source, index: 31, ref: 'e32', parentIndex: 30, label: 'Screen' };
      nodes.splice(6, 0, { ...nodes[6]!, index: 30, ref: 'e31', rect }, control);
    }
    const covered = coveredLabels(nodes);
    if (kind !== 'host') assert.ok(covered.includes('Screen'));
    assert.ok(covered.includes('Cancel'));
    assert.equal(covered.includes('Title field'), kind === 'field' || typeof kind === 'number');
  });

  for (const focused of [true, false]) {
    const overlays = ['none', 'Toolbar', 'NavigationBar'];
    const cases = [0, 202, 422].flatMap((row) => overlays.map((type) => ({ row, type })));
    test.for(cases)(`focus=${focused} $type row $row, ${order}`, ({ type, row }) => {
      const nodes = sheet();
      nodeWithLabel(nodes, 'Title field').focused = focused;
      const toolbar = type === 'Toolbar';
      if (type !== 'none') {
        const rect = { x: 0, y: toolbar ? 253 : 320, width: 402, height: toolbar ? 58 : 44 };
        nodes.splice(17, 0, { index: 30, parentIndex: 0, depth: 1, type, role: `UI${type}`, rect });
      }
      if (row) {
        const rect = { x: 0, y: row, width: 402, height: row === 202 ? 40 : 72 };
        nodes[12] = { ...nodes[12]!, parentIndex: 0, depth: 1, rect };
        const child = { x: 24, y: row + 4, width: 100, height: 24 };
        nodes[13] = { ...nodes[11]!, index: 13, ref: 'e14', parentIndex: 12, rect: child };
        if (row === 422) nodes[11] = { ...nodes[11]!, parentIndex: 0, depth: 1 };
      }
      const covered = coveredLabels(nodes);
      const ambiguous = row === 202 || (row === 422 && !focused);
      assert.equal(covered.includes('Title field'), toolbar || (ambiguous && !focused));
      assert.equal(covered.includes('Paste'), ambiguous || type === 'NavigationBar');
      assert.equal(covered.includes('Cancel'), ambiguous);
    });
  }
}

test.for(['NavigationBar', 'Cancel', 'Paste', 'TextField'])('popover over %s', (name) => {
  const nodes = captures().nestedNavigationSheetInteractive;
  const target = nodes.find((node) => (node.label ?? node.type) === name)!;
  const { x, y, width, height } = target.rect!;
  const rect = { x, y, width, height: height + 1 };
  nodes.splice(17, 0, { index: 30, parentIndex: 0, depth: 1, type: 'Popover', rect });
  const annotated = annotateCoveredSnapshotNodes(nodes);
  assert.equal(annotated.find((node) => node.ref === target.ref)?.interactionBlocked, 'covered');
  if (name !== 'NavigationBar')
    assert.equal(nodeWithLabel(annotated, 'Save').interactionBlocked, undefined);
  assert.equal(nodeWithLabel(annotated, 'Title field').interactionBlocked, undefined);
});

const NESTED_SHEET_SCREEN = { x: 0, y: 0, width: 402, height: 874 };

/**
 * An undimmed sheet over a screen with one button. The sheet's content is a scroll view holding a
 * focused, editable field — the reporter's form — and the sheet hosts a nested navigation stack,
 * so two empty floating-bar containers are listed as siblings of the root.
 * `nestedHostBeforeNavigationBar` lists the nested container ahead of the sheet's navigation bar
 * instead of behind it.
 */
function nestedSheetNodes(nestedHostBeforeNavigationBar: boolean): RawSnapshotNode[] {
  const root: RawSnapshotNode = {
    index: 0,
    depth: 0,
    type: 'Application',
    label: 'App',
    rect: NESTED_SHEET_SCREEN,
  };
  const underlayButton: RawSnapshotNode = {
    index: 1,
    parentIndex: 0,
    depth: 1,
    type: 'Button',
    label: 'Underlay button',
    rect: { x: 16, y: 300, width: 370, height: 44 },
    hittable: true,
  };
  const navigationBar: RawSnapshotNode = {
    index: 2,
    parentIndex: 0,
    depth: 1,
    type: 'NavigationBar',
    role: 'UINavigationBar',
    label: 'Sheet',
    rect: { x: 0, y: 78, width: 402, height: 54 },
  };
  const sheetScroll: RawSnapshotNode = {
    index: 3,
    parentIndex: 0,
    depth: 1,
    type: 'ScrollView',
    rect: { x: 0, y: 202, width: 402, height: 344 },
  };
  const sheetField: RawSnapshotNode = {
    index: 4,
    parentIndex: 3,
    depth: 2,
    type: 'TextField',
    label: 'Sheet field',
    rect: { x: 16, y: 250, width: 370, height: 44 },
    hittable: true,
    focused: true,
    editable: true,
  };
  const nestedHost: RawSnapshotNode = {
    index: 5,
    parentIndex: 0,
    depth: 1,
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    label: 'Toolbar',
    rect: { x: 0, y: 202, width: 402, height: 672 },
    hittable: true,
  };
  const sheetHost: RawSnapshotNode = {
    index: 6,
    parentIndex: 0,
    depth: 1,
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    label: 'Toolbar',
    rect: { x: 0, y: 62, width: 402, height: 812 },
    hittable: true,
  };
  return nestedHostBeforeNavigationBar
    ? [root, underlayButton, nestedHost, navigationBar, sheetScroll, sheetField, sheetHost]
    : [root, underlayButton, navigationBar, sheetScroll, sheetField, nestedHost, sheetHost];
}

test('a nested empty floating-bar container after the sheet navigation bar keeps the focused form field fillable and the screen beneath covered (#5240)', () => {
  const covered = coveredLabels(nestedSheetNodes(false));
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
  assert.ok(!covered.includes('Sheet field'), 'is the focused form field on the sheet');
});

test('a nested empty floating-bar container before the sheet navigation bar keeps the focused form field fillable and the screen beneath covered (#5240)', () => {
  const covered = coveredLabels(nestedSheetNodes(true));
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
  assert.ok(!covered.includes('Sheet field'), 'is the focused form field on the sheet');
});

const OBSTRUCTING_OVERLAYS = [
  { name: 'navigation bar', type: 'NavigationBar', role: 'UINavigationBar' },
  { name: 'toolbar', type: 'Toolbar', role: 'UIToolbar' },
  { name: 'popover', type: 'Popover', role: '' },
];

test.for(OBSTRUCTING_OVERLAYS)(
  'a real $name over the focused form field keeps it covered beside the nested stack (#5240)',
  ({ type, role }) => {
    // A real overlay drawn over the focused field's fill point obstructs it. The recursive scan
    // discounts that overlay through the sheet host, so the exemption must conservatively decline
    // rather than let the field fall through to a fill the overlay blocks.
    const nodes = nestedSheetNodes(false);
    nodes.splice(5, 0, {
      index: 7,
      parentIndex: 0,
      depth: 1,
      type,
      role: role === '' ? undefined : role,
      rect: { x: 0, y: 240, width: 402, height: 60 },
      hittable: true,
    });
    const covered = coveredLabels(nodes);
    assert.ok(covered.includes('Sheet field'), 'the overlay obstructs the fill point');
  },
);

test('a full-viewport floating-bar host between the field and the nested stack keeps the field covered (#5240)', () => {
  // A full-viewport floating-bar container is viewport chrome, not an overlayPosition, so the
  // recursive scan never discounts it through the sheet host and the overlay decline cannot see
  // it. The branch and the nested host then sit in different presentations, so the exemption
  // declines and the field stays covered, matching the base verdict.
  const nodes = nestedSheetNodes(false);
  nodes.splice(5, 0, {
    index: 7,
    parentIndex: 0,
    depth: 1,
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    label: 'Toolbar',
    rect: NESTED_SHEET_SCREEN,
    hittable: true,
  });
  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Sheet field'), 'the field stays covered');
});

test('a later floating-bar host does not inherit the exemption across the sheet (#5240)', () => {
  // A third, larger floating-bar container listed after the sheet's own host is a later
  // presentation. It must not skip the intervening sheet host to borrow the nested container and
  // exempt the sheet's form: the field stays covered by that later host.
  const nodes = nestedSheetNodes(false);
  nodes.push({
    index: 7,
    parentIndex: 0,
    depth: 1,
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    label: 'Toolbar',
    rect: { x: 0, y: 40, width: 402, height: 834 },
    hittable: true,
  });
  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Sheet field'), 'the later host covers the sheet field');
});

test('unfocused fields and buttons in the aligned form scroll stay reachable (#5761)', () => {
  const nodes = nestedSheetNodes(false);
  nodes.splice(5, 0, {
    index: 7,
    parentIndex: 3,
    depth: 2,
    type: 'TextField',
    label: 'Unfocused field',
    rect: { x: 16, y: 360, width: 370, height: 44 },
    hittable: true,
    editable: true,
  });
  nodes.splice(6, 0, {
    index: 8,
    parentIndex: 3,
    depth: 2,
    type: 'Button',
    label: 'Scroll button',
    rect: { x: 16, y: 430, width: 370, height: 44 },
    hittable: true,
  });
  const covered = coveredLabels(nodes);
  assert.ok(!covered.includes('Sheet field'), 'the focused form field is exempt');
  assert.ok(!covered.includes('Unfocused field'));
  assert.ok(!covered.includes('Scroll button'));
});

test("an underlay control between the screen's bottom toolbar and the sheet stays covered beside the nested container (#5240)", () => {
  // The screen beneath keeps its own bottom toolbar. A control listed after that toolbar and
  // before the sheet's navigation bar sits between the screen and the sheet, so it must stay
  // covered even though a nested empty floating-bar container and the sheet's own host follow it.
  // The sheet's focused form field stays fillable; the underlay controls stay covered.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 0, width: 402, height: 791 },
    },
    {
      index: 2,
      parentIndex: 1,
      depth: 2,
      type: 'Button',
      label: 'Lower row',
      rect: { x: 16, y: 600, width: 370, height: 52 },
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: 'UIToolbar',
      rect: { x: 0, y: 791, width: 402, height: 49 },
    },
    {
      index: 9,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 150, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 4,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      role: 'UINavigationBar',
      label: 'Sheet',
      rect: { x: 0, y: 78, width: 402, height: 54 },
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 202, width: 402, height: 344 },
    },
    {
      index: 6,
      parentIndex: 5,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
      focused: true,
      editable: true,
    },
    {
      index: 7,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 8,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Lower row'), 'sits beneath the undimmed sheet');
  assert.ok(covered.includes('Underlay button'), 'stays between the screen and the sheet');
  assert.ok(!covered.includes('Sheet field'), 'is the focused form field on the sheet');
});

test('an ambiguous nested floating-bar container without a navigation bar keeps the screen beneath covered (#5240)', () => {
  // Without a navigation bar or an earlier host, and with no focused form in the sheet, there is
  // nothing to exempt: the screen beneath stays covered and the unfocused sheet field keeps the
  // covered verdict.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 202, width: 402, height: 344 },
    },
    {
      index: 3,
      parentIndex: 2,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 4,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
  assert.ok(covered.includes('Sheet field'), 'unfocused field keeps the covered verdict');
});

test('an enclosed underlay navigation bar below the sheet host top edge keeps the screen covered (#5240)', () => {
  // The screen beneath keeps its navigation bar, one point below the sheet host's top edge, and
  // the sheet has none of its own. No pixel offset may turn the screen's bar into the sheet's own
  // boundary: the screen stays covered and the unfocused sheet field keeps the legacy verdict.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      role: 'UINavigationBar',
      label: 'Screen bar',
      rect: { x: 0, y: 63, width: 402, height: 54 },
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 202, width: 402, height: 344 },
    },
    {
      index: 4,
      parentIndex: 3,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 6,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
  assert.ok(covered.includes('Screen bar'));
  assert.ok(covered.includes('Sheet field'), 'keeps the legacy verdict without a focused form');
});

test('an earlier full-viewport floating-bar host on the screen beneath does not exempt the underlay (#5240)', () => {
  // The screen beneath keeps its own full-viewport floating-bar host. It is exempt as viewport
  // chrome and is not the sheet's boundary, so it neither covers nor exempts the underlay: the
  // underlay button stays covered and the unfocused sheet field keeps the covered verdict.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 0, width: 402, height: 874 },
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 202, width: 402, height: 344 },
    },
    {
      index: 4,
      parentIndex: 3,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 6,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
  assert.ok(covered.includes('Sheet field'), 'unfocused field keeps the covered verdict');
});

test('equal-frame empty floating-bar hosts resolve through the sibling-sized exemption (#5240)', () => {
  // Two hosts with one frame are the sibling-sized exemption's shape, not a nested pair: the
  // focused-form exemption requires strict containment and distinct frames, and nothing here
  // covers the content.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
  ];

  assert.deepEqual(coveredLabels(nodes), []);
});

test('a nested floating-bar container that publishes a child does not exempt the focused form (#5240)', () => {
  // The raw tree publishes a FloatingBarHostingView child per container. A container that draws
  // through children is not empty nested chrome, so it does not anchor the exemption: even the
  // focused form field stays covered, and the screen beneath stays covered.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      role: 'UINavigationBar',
      label: 'Sheet',
      rect: { x: 0, y: 62, width: 402, height: 54 },
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 202, width: 402, height: 344 },
    },
    {
      index: 4,
      parentIndex: 3,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
      focused: true,
      editable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 6,
      parentIndex: 5,
      depth: 2,
      type: 'Other',
      label: 'FloatingBarHostingView',
      rect: { x: 0, y: 202, width: 402, height: 672 },
    },
    {
      index: 7,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
  assert.ok(covered.includes('Sheet field'), 'published child blocks the exemption');
});

test('a real toolbar over a sheet field still marks that field covered beside nested floating-bar containers (#5240)', () => {
  // The control from the review: a real `UIToolbar` drawn over the field obstructs it even when a
  // nested empty floating-bar container and the sheet's own container follow it.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      role: 'UINavigationBar',
      label: 'Sheet',
      rect: { x: 0, y: 62, width: 402, height: 54 },
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: 'UIToolbar',
      label: 'Formatting',
      rect: { x: 0, y: 240, width: 402, height: 60 },
      hittable: true,
    },
    {
      index: 4,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  assert.ok(coveredLabels(nodes).includes('Sheet field'));
});

test('the aligned form and navigation bar stay reachable without focus (#5761)', () => {
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      role: 'UINavigationBar',
      label: 'Sheet',
      rect: { x: 0, y: 78, width: 402, height: 54 },
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 202, width: 402, height: 344 },
    },
    {
      index: 4,
      parentIndex: 3,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 250, width: 370, height: 44 },
      hittable: true,
      editable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 6,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(!covered.includes('Sheet field'));
  assert.ok(!covered.includes('Sheet'));
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
});

test('a focused field in a scroll branch unrelated to the nested container stays covered (#5240)', () => {
  // The focused field's scroll branch starts below the nested container's top edge, so it is not
  // the nested stack's form. The exemption does not widen to it: the field stays covered.
  const nodes: RawSnapshotNode[] = [
    { index: 0, depth: 0, type: 'Application', label: 'App', rect: NESTED_SHEET_SCREEN },
    {
      index: 1,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      label: 'Underlay button',
      rect: { x: 16, y: 300, width: 370, height: 44 },
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      depth: 1,
      type: 'NavigationBar',
      role: 'UINavigationBar',
      label: 'Sheet',
      rect: { x: 0, y: 78, width: 402, height: 54 },
    },
    {
      index: 3,
      parentIndex: 0,
      depth: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 300, width: 402, height: 244 },
    },
    {
      index: 4,
      parentIndex: 3,
      depth: 2,
      type: 'TextField',
      label: 'Sheet field',
      rect: { x: 16, y: 350, width: 370, height: 44 },
      hittable: true,
      focused: true,
      editable: true,
    },
    {
      index: 5,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 202, width: 402, height: 672 },
      hittable: true,
    },
    {
      index: 6,
      parentIndex: 0,
      depth: 1,
      type: 'Toolbar',
      role: '_UIFloatingBarContainerView',
      label: 'Toolbar',
      rect: { x: 0, y: 62, width: 402, height: 812 },
      hittable: true,
    },
  ];

  const covered = coveredLabels(nodes);
  assert.ok(covered.includes('Sheet field'), 'unrelated branch is not exempt');
  assert.ok(covered.includes('Sheet'), 'a bar alone cannot prove the nested presentation');
  assert.ok(covered.includes('Underlay button'), 'sits beneath the undimmed sheet');
});
