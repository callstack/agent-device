import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { readSnapshotNodeCutControls } from '@agent-device/kernel/rect-center';
import { createIosSnapshotRequest, deriveIosCaptureHint } from '../ios-snapshot-planning.ts';
import { presentIosSnapshot } from './engine.ts';

const SCREEN = { x: 0, y: 0, width: 402, height: 874 };
const ROW = { x: 16, y: 755, width: 370, height: 52 };
const TREE: RawSnapshotNode[] = [
  { index: 0, depth: 0, type: 'Application', label: 'Settings', rect: SCREEN },
  { index: 1, depth: 1, parentIndex: 0, type: 'CollectionView', label: 'List', rect: SCREEN },
  { index: 2, depth: 2, parentIndex: 1, type: 'Cell', label: 'General', rect: ROW },
  { index: 3, depth: 3, parentIndex: 2, type: 'Other', label: 'Row', rect: ROW },
  { index: 4, depth: 4, parentIndex: 3, type: 'Button', identifier: 'general', rect: ROW },
];

function cutControlTypes(limits: { depth?: number; scope?: string }) {
  const request = createIosSnapshotRequest({ interactiveOnly: false, ...limits });
  const { nodes } = presentIosSnapshot(
    {
      stage: 'acquired',
      acquisition: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        nodes: TREE,
        truncated: false,
        viewport: { kind: 'reported', rect: SCREEN },
        hint: { ...deriveIosCaptureHint(request), acquisitionIntent: 'full' },
        lineage: { targetId: 'simulator' },
        residue: [],
      },
    },
    request,
  );
  return nodes.map((node) => [
    node.type,
    readSnapshotNodeCutControls(node).map(({ type }) => type),
  ]);
}

test('a node keeps the same-frame descendants a depth limit cut, and not the ones it shows', () => {
  assert.deepEqual(cutControlTypes({ depth: 2 }), [
    ['Application', []],
    ['CollectionView', []],
    ['Cell', ['Other', 'Button']],
  ]);
  assert.deepEqual(cutControlTypes({ depth: 3 }), [
    ['Application', []],
    ['CollectionView', []],
    ['Cell', ['Button']],
    ['Other', ['Button']],
  ]);
  assert.deepEqual(cutControlTypes({ scope: 'General', depth: 1 }), [
    ['Cell', ['Button']],
    ['Other', ['Button']],
  ]);
});

test('a snapshot without a depth limit keeps no cut controls', () => {
  for (const limits of [{}, { scope: 'General' }]) {
    assert.equal(
      cutControlTypes(limits).every(([, controls]) => controls!.length === 0),
      true,
    );
  }
});
