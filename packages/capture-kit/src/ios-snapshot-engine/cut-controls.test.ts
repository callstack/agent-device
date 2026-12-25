import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { readSnapshotNodeCutControl } from '@agent-device/kernel/rect-center';
import { createIosSnapshotRequest, deriveIosCaptureHint } from '../ios-snapshot-planning.ts';
import { presentIosSnapshot } from './engine.ts';

const SCREEN = { x: 0, y: 0, width: 402, height: 874 };
const ROW = { x: 16, y: 755, width: 370, height: 52 };
const ROOT: RawSnapshotNode[] = [
  { index: 0, depth: 0, type: 'Application', label: 'Settings', rect: SCREEN },
  { index: 1, depth: 1, parentIndex: 0, type: 'CollectionView', label: 'List', rect: SCREEN },
  { index: 2, depth: 2, parentIndex: 1, type: 'Cell', label: 'General', rect: ROW },
];
const WRAPPER = { index: 3, depth: 3, parentIndex: 2, type: 'Other', label: 'Row', rect: ROW };
const BUTTON = { type: 'Button', identifier: 'general', rect: ROW, hittable: true };

function cutControls(tree: RawSnapshotNode[], limits: { depth?: number; scope?: string }) {
  const request = createIosSnapshotRequest({ interactiveOnly: false, ...limits });
  const { nodes } = presentIosSnapshot(
    {
      stage: 'acquired',
      acquisition: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        nodes: tree,
        truncated: false,
        viewport: { kind: 'reported', rect: SCREEN },
        hint: { ...deriveIosCaptureHint(request), acquisitionIntent: 'full' },
        lineage: { targetId: 'simulator' },
        residue: [],
      },
    },
    request,
  );
  return nodes.flatMap((node) => {
    const control = readSnapshotNodeCutControl(node);
    return control ? [[node.type, control.identifier]] : [];
  });
}

test('a row keeps the control that a depth limit cut, and not one it shows', () => {
  const tree = [
    ...ROOT,
    { ...WRAPPER, hittable: true },
    { ...BUTTON, index: 4, depth: 4, parentIndex: 3 },
  ];
  assert.deepEqual(cutControls(tree, { depth: 2 }), [['Cell', 'general']]);
  assert.deepEqual(cutControls(tree, { depth: 3 }), [
    ['Cell', 'general'],
    ['Other', 'general'],
  ]);
  assert.deepEqual(cutControls(tree, { scope: 'General', depth: 0 }), [['Cell', 'general']]);
  for (const limits of [{ depth: 4 }, { scope: 'General' }, {}]) {
    assert.deepEqual(cutControls(tree, limits), []);
  }
});

test('a control the row would not resolve to in the whole tree is not kept', () => {
  const child = { ...BUTTON, index: 3, depth: 3, parentIndex: 2 };
  for (const cut of [
    [{ ...child, hittable: false }],
    [child, { ...child, index: 4, identifier: 'cover' }],
    [WRAPPER, { ...BUTTON, index: 4, depth: 4, parentIndex: 3 }],
    [{ ...child, identifier: undefined, label: 'Continue' }],
  ]) {
    assert.deepEqual(cutControls([...ROOT, ...cut], { depth: 2 }), []);
  }
  const container = { ...ROOT[2]!, identifier: 'container' };
  assert.deepEqual(cutControls([ROOT[0]!, ROOT[1]!, container, child], { depth: 2 }), []);
});
