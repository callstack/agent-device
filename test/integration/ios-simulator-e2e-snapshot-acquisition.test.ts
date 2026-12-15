import assert from 'node:assert/strict';
import test from 'node:test';

import { assertSimulatorSnapshotAcquisition } from './ios-simulator-e2e/live-snapshot-depth-frontier.ts';

// #3328, pinned without a simulator: the depth-frontier scenario accepts either acquisition it
// can present depth facts from — the AX bridge (which publishes no verdict) or the XCTest runner
// the route sent the capture to (which always stamps its strategy) — and rejects only a capture
// whose own typed verdict says it degraded or served nothing. The positives are the exact shapes
// of the two failing main runs (37145696803, 37459193672), whose healthy `tree` verdict the old
// assertion failed on the word `tree`.

const HITTABLE = 'viewport-derived hittability evidence';

function capture(quality: unknown): { json?: any } {
  return {
    json: {
      success: true,
      data: {
        nodes: [{ index: 0, depth: 0, hittable: true }],
        ...(quality === undefined ? {} : { snapshotQuality: quality }),
        warnings: [HITTABLE],
      },
    },
  };
}

test('an AX-bridge capture carries no verdict and is accepted', () => {
  assertSimulatorSnapshotAcquisition(capture(undefined), 'regular depth-1 snapshot');
});

for (const backend of ['tree', 'queries', 'private-ax'] as const) {
  // This scenario only runs bridge-eligible, unpinned regular captures, so a healthy runner
  // verdict here always carries the route's typed skip reason; a reason-less healthy verdict is
  // the loss of that disclosure and is rejected below. The pre-selected pair keeps its own
  // recovered verdicts, and a verdict-free capture stays the bridge's disclosure (above).
  test(`a runner-served capture disclosing the ${backend} strategy with the skip reason is accepted`, () => {
    assertSimulatorSnapshotAcquisition(
      capture({
        state: 'healthy',
        backend,
        reasonCode: 'bridge-fallback',
        timing: { acquisitionMs: 64.7, presentationMs: 0.09 },
      }),
      'regular depth-1 snapshot',
    );
  });
}

for (const reasonCode of ['deferred', 'requested-backend'] as const) {
  test(`a pre-selected-backend recovered verdict (${reasonCode}) is accepted`, () => {
    assertSimulatorSnapshotAcquisition(
      capture({ state: 'recovered', backend: 'private-ax', reasonCode }),
      'full raw visible-depth snapshot',
    );
  });
}

test('a runner-served capture disclosing the typed bridge-fallback reason is accepted', () => {
  // The #3328 circuit-disabled shape: the route left the capture on the XCTest runner and
  // disclosed that skip through the typed reason code. The smoke assertion reads the typed reason
  // and the quality state, never the fallback warning's wording.
  assertSimulatorSnapshotAcquisition(
    capture({
      state: 'healthy',
      backend: 'tree',
      reasonCode: 'bridge-fallback',
      timing: { acquisitionMs: 64.7, presentationMs: 0.09 },
    }),
    'regular depth-1 snapshot',
  );
});

test('a bridge-skipped capture whose typed disclosure is lost is rejected', () => {
  // Removing the host's `bridge-fallback` stamp must fail here, not pass silently: this
  // bridge-eligible, unpinned regular capture disclosed a runner verdict, so on this route a
  // healthy verdict carries the typed skip reason. A healthy verdict with no reason IS the loss
  // of that disclosure; only a verdict-free capture (the bridge's own disclosure) stays
  // acceptable, and it carries no runner verdict for this branch to see.
  assert.throws(
    () =>
      assertSimulatorSnapshotAcquisition(
        capture({ state: 'healthy', backend: 'tree' }),
        'regular depth-1 snapshot',
      ),
    /disclosed a bridge skip without the typed bridge-fallback reason/,
  );
});

test('an unrelated recovered verdict with AX-looking prose is rejected', () => {
  // Negative coverage for #2972: prose that merely mentions an AX failure under a degradation
  // reason code cannot select the fallback's acceptance. Only the typed code does.
  assert.throws(
    () =>
      assertSimulatorSnapshotAcquisition(
        capture({
          state: 'recovered',
          backend: 'tree',
          reasonCode: 'capture-failed',
          reason: 'the snapshot hit an illegal argument while serializing the accessibility tree',
        }),
        'regular depth-1 snapshot',
      ),
    /fell back to another capture strategy mid-capture/,
  );
});

test('a capture that recovered to another strategy mid-capture is rejected', () => {
  // The closest negative to the pre-selected pair: the same `recovered` state with a degradation
  // code means the strategy the presented depth belongs to failed mid-capture, so the tree the
  // frontier assertions would read is not a comparable view of the screen (#1569).
  for (const reasonCode of [
    'capture-failed',
    'presentation-failed',
    'bridge-fallback',
    undefined,
  ]) {
    assert.throws(
      () =>
        assertSimulatorSnapshotAcquisition(
          capture({ state: 'recovered', backend: 'tree', ...(reasonCode ? { reasonCode } : {}) }),
          'regular depth-1 snapshot',
        ),
      /fell back to another capture strategy mid-capture/,
    );
  }
});

test('a sparse capture is rejected whatever strategy it names', () => {
  assert.throws(
    () =>
      assertSimulatorSnapshotAcquisition(
        capture({ state: 'sparse', backend: 'tree', reasonCode: 'sparse-tree' }),
        'regular depth-1 snapshot',
      ),
    /no backend served this screen/,
  );
});

test('a verdict with a state outside the declared vocabulary is rejected', () => {
  // The kernel declares ['healthy', 'recovered', 'sparse'] and the runner's allCases is pinned to
  // the same fixture; a verdict outside that set means the two sides diverged, and certifying
  // depth facts off a tree the lane cannot classify is the same meaningless-green defect as
  // ruling a sparse capture healthy.
  for (const state of ['unknown', 'degraded', undefined]) {
    assert.throws(
      () =>
        assertSimulatorSnapshotAcquisition(
          capture({ ...(state === undefined ? {} : { state }), backend: 'tree' }),
          'regular depth-1 snapshot',
        ),
      /state outside the declared vocabulary/,
    );
  }
});

test('a capture that declares its hittability evidence missing is rejected', () => {
  assert.throws(
    () =>
      assertSimulatorSnapshotAcquisition(
        {
          json: {
            success: true,
            data: {
              nodes: [{ index: 0, depth: 0 }],
              warnings: [
                'iOS snapshot acquisition does not provide hittability evidence; regular snapshots omit unverified hittability while raw snapshots preserve supplied facts.',
              ],
            },
          },
        },
        'regular depth-1 snapshot',
      ),
    /must derive hittability/,
  );
});
