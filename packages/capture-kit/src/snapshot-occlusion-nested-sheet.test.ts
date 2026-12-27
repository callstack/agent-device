import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import capture from './snapshot-occlusion-ios27-system-toolbars.fixture.json' with { type: 'json' };
import { annotateCoveredSnapshotNodes } from './snapshot-occlusion.ts';

function coveredLabels(nodes: RawSnapshotNode[]) {
  const annotated = annotateCoveredSnapshotNodes(nodes);
  return annotated.filter((node) => node.interactionBlocked).map((node) => node.label);
}

for (const order of ['inner first', 'outer first']) {
  function sheet() {
    const nodes: RawSnapshotNode[] = structuredClone(capture.nestedNavigationSheetInteractive);
    if (order === 'outer first') nodes.splice(17, 2, nodes[18]!, nodes[17]!);
    return nodes;
  }

  test(`the captured sheet keeps navigation and form controls reachable, ${order} (#5240, #5761)`, () => {
    const refs = ['e2', 'e3', 'e5', 'e9', 'e10', 'e12', 'e14', 'e17'];
    const nodes = annotateCoveredSnapshotNodes(sheet());
    const clear = nodes.filter((node) => !node.interactionBlocked).map((node) => node.ref);
    for (const ref of refs) assert.ok(clear.includes(ref), ref);
  });

  test(`focused navigation search respects a separate toolbar, ${order}`, () => {
    const nodes = sheet();
    nodes[8]!.focused = false;
    const search = { type: 'SearchField', role: 'UISearchField', label: 'Search' };
    nodes[2] = { ...nodes[2]!, ...search, editable: true, focused: true };
    assert.ok(!coveredLabels(nodes).includes('Search'));
    const rect = { x: 0, y: 70, width: 402, height: 64 };
    nodes.splice(17, 0, { index: 30, parentIndex: 0, depth: 1, type: 'Toolbar', rect });
    assert.ok(coveredLabels(nodes).includes('Search'));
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
    for (const key of ['Cancel', 'Title field', 'Paste']) assert.ok(covered.includes(key), key);
  });

  test.for(['host', 'text', 'button', 'field', 202, 203, 282])(`underlay %s, ${order}`, (kind) => {
    const nodes = sheet();
    const rect = { x: 0, y: 202, width: 402, height: 500 };
    if (kind === 'host') nodes.splice(6, 0, ...nodes.splice(17, 1));
    else if (kind === 'text') {
      const rect = { x: 16, y: 145, width: 370, height: 40 };
      const text = { ...nodes[8]!, focused: false, label: 'Screen', rect };
      nodes[5] = { ...text, index: 5, ref: 'e6', parentIndex: 0, depth: 1 };
    } else {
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
    for (const label of ['Cancel', 'Save']) assert.ok(covered.includes(label), label);
    assert.equal(covered.includes('Title field'), kind === 'field' || typeof kind === 'number');
  });

  for (const focused of [true, false]) {
    const overlays = ['none', 'Toolbar', 'NavigationBar'];
    const cases = [0, 202, 422].flatMap((row) => overlays.map((type) => ({ row, type })));
    test.for(cases)(`focus=${focused} $type row $row, ${order}`, ({ type, row }) => {
      const nodes = sheet();
      nodes[8]!.focused = focused;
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
