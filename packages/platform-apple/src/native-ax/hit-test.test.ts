import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import {
  SNAPSHOT_SOURCE_PROTOCOL_VERSION,
  SNAPSHOT_SOURCE_VERSION,
} from '../snapshot-source/protocol.ts';
import { acceptNativeAxHit, isSameElement } from './hit-test.ts';

const PID = 7;
const limits = {
  maxRequestBytes: 1_024,
  maxResponseBytes: 65_536,
  maxNodes: 100,
  maxTraversalDepth: 10,
  maxDurationMs: 1_000,
};

test('receiver identity tolerates one-point capture rounding and value changes only', () => {
  const node: RawSnapshotNode = {
    index: 0,
    type: 'Button',
    role: 'UIButton',
    identifier: 'buy',
    label: 'Buy',
    value: '1',
    rect: { x: 1, y: 2, width: 50, height: 44 },
  };
  const rect = { x: 1, y: 2, width: 50, height: 44 };
  const updated: RawSnapshotNode = { ...node, value: '2', rect: { ...rect, x: 2 } };
  assert.ok(isSameElement(node, updated));
  for (const change of [
    { identifier: 'other' },
    { role: 'other' },
    { type: 'Other' },
    { label: 'New' },
    { rect: undefined },
    { rect: { ...rect, y: 3.01 } },
  ]) {
    assert.equal(isSameElement(node, { ...node, ...change }), false);
  }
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
  [
    {
      hit: {
        ...envelope.hit,
        landscape: { rotation: 'rot90', width: 844, height: 390, x: 390, y: 20 },
      },
    },
    'hit-invalid',
  ],
  [
    {
      hit: {
        ...envelope.hit,
        landscape: { rotation: 'rot180', width: 844, height: 390, x: 20, y: 20 },
      },
    },
    'hit-invalid',
  ],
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
