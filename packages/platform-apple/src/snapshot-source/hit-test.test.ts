import assert from 'node:assert/strict';
import { test } from 'vitest';

import { SNAPSHOT_SOURCE_PROTOCOL_VERSION, SNAPSHOT_SOURCE_VERSION } from './protocol.ts';
import { acceptNativeAxHit } from './hit-test.ts';

const PID = 7;
const limits = {
  maxRequestBytes: 1_024,
  maxResponseBytes: 65_536,
  maxNodes: 100,
  maxTraversalDepth: 10,
  maxDurationMs: 1_000,
};

const expected = { requestId: 'r1', pid: PID, generation: 'g1', processStartTime: 'guest-1' };
const envelope = {
  protocolVersion: SNAPSHOT_SOURCE_PROTOCOL_VERSION,
  sourceVersion: SNAPSHOT_SOURCE_VERSION,
  ...expected,
  ok: true,
  hit: {
    pid: PID,
    node: {
      XC_kAXXCAttributeElementType: 'UIButton',
      XC_kAXXCAttributeLabel: 'Buy',
      XC_kAXXCAttributeFrame: { X: 1, Y: 1, Width: 100, Height: 100 },
      XC_kAXXCAttributeChildren: [],
    },
  },
};

test('accepts a hit and a null hit', () => {
  assert.equal(acceptNativeAxHit(envelope, expected, limits)?.node.label, 'Buy');
  assert.equal(acceptNativeAxHit({ ...envelope, hit: null }, expected, limits), null);
});

test('preserves the panel point on both landscape turns', () => {
  for (const rotation of ['rot90', 'rot270']) {
    const landscape = { rotation, width: 844, height: 390, x: 20, y: 80 };
    assert.deepEqual(
      acceptNativeAxHit({ ...envelope, hit: { ...envelope.hit, landscape } }, expected, limits)
        ?.landscape,
      landscape,
    );
  }
});

test.each([
  [{ hit: { ...envelope.hit, node: { XC_kAXXCAttributeChildren: [] } } }, 'hit-invalid'],
  [{ processStartTime: undefined }, 'hit-test-target-mismatch'],
  [{ processStartTime: 'guest-2' }, 'hit-test-target-mismatch'],
  [{ hit: { ...envelope.hit, pid: PID + 1 } }, 'hit-invalid'],
  [{ hit: { ...envelope.hit, node: [envelope.hit.node] } }, 'hit-invalid'],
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
