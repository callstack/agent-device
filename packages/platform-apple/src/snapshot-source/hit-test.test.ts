import assert from 'node:assert/strict';
import { test } from 'vitest';

import { SNAPSHOT_SOURCE_PROTOCOL_VERSION, SNAPSHOT_SOURCE_VERSION } from './protocol.ts';
import { DEFAULT_SNAPSHOT_SOURCE_LIMITS as limits } from './limits.ts';
import { acceptNativeAxHit } from './hit-test.ts';

const PID = 7;
const expected = { requestId: 'r1', pid: PID, generation: 'g1', processStartTime: 'guest-1' };
const envelope = {
  protocolVersion: SNAPSHOT_SOURCE_PROTOCOL_VERSION,
  sourceVersion: SNAPSHOT_SOURCE_VERSION,
  ...expected,
  ok: true,
  hit: {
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

const panel = { rotation: 'rot90', width: 844, height: 390, x: 20, y: 80 };
function panelHit(landscape: typeof panel) {
  return { hit: { ...envelope.hit, landscape } };
}

test('preserves the panel point on both landscape turns', () => {
  for (const rotation of ['rot90', 'rot270']) {
    const landscape = { ...panel, rotation };
    assert.deepEqual(
      acceptNativeAxHit({ ...envelope, ...panelHit(landscape) }, expected, limits)?.landscape,
      landscape,
    );
  }
});

test.each([
  [{ hit: { ...envelope.hit, node: { XC_kAXXCAttributeChildren: [] } } }, 'hit-invalid'],
  [{ processStartTime: undefined }, 'hit-test-target-mismatch'],
  [{ processStartTime: 'guest-2' }, 'hit-test-target-mismatch'],
  [{ hit: { ...envelope.hit, node: [envelope.hit.node] } }, 'hit-invalid'],
  [{ pid: PID + 1 }, 'hit-test-target-mismatch'],
  [{ generation: 'g2' }, 'hit-test-target-mismatch'],
  [panelHit({ ...panel, x: panel.height }), 'hit-invalid'],
  [panelHit({ ...panel, rotation: 'rot180' }), 'hit-invalid'],
  [{ hit: undefined }, 'hit-invalid'],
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

test('only an explicit positive touch receiver match authorizes a press', () => {
  for (const value of [undefined, null, false, 1, 'true', true, 'element', 'inner-switch']) {
    const hit = { ...envelope.hit, touchMatch: value };
    assert.equal(
      acceptNativeAxHit({ ...envelope, hit }, expected, limits)?.touchMatch,
      value === 'element' || value === 'inner-switch' ? value : undefined,
    );
  }
});
