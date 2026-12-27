import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import {
  SNAPSHOT_SOURCE_PROTOCOL_VERSION,
  SNAPSHOT_SOURCE_VERSION,
} from '../snapshot-source/protocol.ts';
import { acceptNativeAxHit, admitPress } from './hit-test.ts';

const PID = 7;
const limits = {
  maxRequestBytes: 1_024,
  maxResponseBytes: 65_536,
  maxNodes: 100,
  maxTraversalDepth: 10,
  maxDurationMs: 1_000,
};

function node(
  index: number,
  parentIndex: number | undefined,
  facts: Partial<RawSnapshotNode>,
): RawSnapshotNode {
  return { index, parentIndex, rect: { x: 0, y: 0, width: 100, height: 40 }, ...facts };
}

const tree = [
  node(0, undefined, { type: 'Application' }),
  node(1, 0, { type: 'Cell', label: 'Cell' }),
  node(2, 1, { type: 'Button', label: 'Buy' }),
  node(3, 2, { type: 'StaticText', label: 'Buy' }),
  node(4, 0, { type: 'Other', label: 'Cover' }),
  node(5, 0, { type: 'Button', label: 'Twin' }),
  node(6, 0, { type: 'Button', label: 'Twin', rect: { x: 200, y: 0, width: 100, height: 40 } }),
  node(7, 0, { type: 'Image', label: 'Same' }),
  node(8, 0, { type: 'Image', label: 'Same' }),
];
const hit = (index: number, pid = PID) => ({ pid, node: tree[index]! });

test.each([
  ['the target', 2, 2, { kind: 'reachable', via: 'target' }],
  ['a child of the target', 2, 3, { kind: 'reachable', via: 'descendant' }],
  ['a container of the target', 2, 1, { kind: 'unproven', reason: 'container' }],
  ['one of two equal elements', 7, 7, { kind: 'unproven', reason: 'hit-ambiguous' }],
])('relates a hit on %s', (_name, target, found, expected) => {
  assert.deepEqual(admitPress(tree, target, PID, hit(found)), expected);
});

test('names the element that covers the target', () => {
  const cover = hit(4);
  assert.deepEqual(admitPress(tree, 2, PID, cover), {
    kind: 'blocked',
    by: 'other-element',
    hit: cover,
  });
});

test('tells twins apart by their frames', () => {
  assert.equal(admitPress(tree, 5, PID, hit(5)).kind, 'reachable');
  assert.equal(admitPress(tree, 5, PID, hit(6)).kind, 'blocked');
});

test('an equal element of another process blocks the press', () => {
  const other = hit(2, 99);
  assert.deepEqual(admitPress(tree, 2, PID, other), {
    kind: 'blocked',
    by: 'other-process',
    hit: other,
  });
});

test('another process can be the content of a web view in the app', () => {
  const web = [...tree, node(9, 0, { type: 'Other', role: 'AXRemoteElement' })];
  assert.deepEqual(admitPress(web, 2, PID, hit(2, 99)), {
    kind: 'unproven',
    reason: 'remote-content',
  });
});

test('claims nothing without an element, or when the element moved after the snapshot', () => {
  assert.deepEqual(admitPress(tree, 2, PID, null), { kind: 'unproven', reason: 'no-element' });
  const moved = { ...tree[2]!, rect: { x: 0, y: 44, width: 100, height: 40 } };
  assert.deepEqual(admitPress(tree, 2, PID, { pid: PID, node: moved }), {
    kind: 'unproven',
    reason: 'hit-not-in-snapshot',
  });
});

const expected = { requestId: 'r1', pid: PID, generation: 'g1' };
const envelope = {
  protocolVersion: SNAPSHOT_SOURCE_PROTOCOL_VERSION,
  sourceVersion: SNAPSHOT_SOURCE_VERSION,
  ...expected,
  ok: true,
  hit: {
    pid: PID,
    node: { XC_kAXXCAttributeLabel: 'Buy', XC_kAXXCAttributeChildren: [] },
  },
};

test('accepts a hit and a null hit', () => {
  assert.equal(acceptNativeAxHit(envelope, expected, limits)?.node.label, 'Buy');
  assert.equal(acceptNativeAxHit({ ...envelope, hit: null }, expected, limits), null);
});

test.each([
  [{ generation: 'g2' }, 'hit-test-target-mismatch'],
  [{ hit: undefined }, 'hit-invalid'],
  [{ hit: { ...envelope.hit, pid: 0 } }, 'hit-invalid'],
  [
    { ok: false, error_kind: 'unsupported', error_code: 'foreground-owner-changed' },
    'foreground-owner-changed',
  ],
])('refuses the reply %j', (change, failureCode) => {
  assert.throws(
    () => acceptNativeAxHit({ ...envelope, ...change }, expected, limits),
    (error: unknown) => (error as { failureCode?: string }).failureCode === failureCode,
  );
});
