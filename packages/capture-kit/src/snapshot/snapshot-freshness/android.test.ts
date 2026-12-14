import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { makeSnapshotState } from '../../snapshot-state.fixtures.ts';
import {
  androidFreshnessReason,
  buildSnapshotSignatures,
  isLikelySnapshotStuckOnPreviousRoute,
  isLikelyStaleSnapshotDrop,
} from './android.ts';
import type { SnapshotFreshnessWindow } from './index.ts';

function labeledNodes(count: number, prefix = 'item'): RawSnapshotNode[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    type: 'Button',
    label: `${prefix}-${index}`,
  }));
}

function anonymousNodes(count: number): RawSnapshotNode[] {
  return Array.from({ length: count }, (_, index) => ({ index, type: 'View' }));
}

function freshnessWindow(
  overrides: Partial<SnapshotFreshnessWindow> = {},
): SnapshotFreshnessWindow {
  return {
    action: 'click',
    markedAt: Date.now(),
    baselineCount: 50,
    baselineContent: [],
    routeComparable: false,
    ...overrides,
  };
}

// --- androidFreshnessReason: the whole three-reason classification ---

test('empty interactive capture over a dozen raw nodes reads as a transitional frame', () => {
  const reason = androidFreshnessReason(
    { snapshot: makeSnapshotState([]), rawNodeCount: 12 },
    freshnessWindow(),
    { interactiveOnly: true },
  );
  assert.equal(reason, 'empty-interactive');
});

test('empty interactive capture stays trusted below the raw-node floor or without disclosure', () => {
  const belowFloor = androidFreshnessReason(
    { snapshot: makeSnapshotState([]), rawNodeCount: 11 },
    freshnessWindow({ baselineCount: 0 }),
    { interactiveOnly: true },
  );
  const undisclosed = androidFreshnessReason(
    { snapshot: makeSnapshotState([]), rawNodeCount: undefined },
    freshnessWindow({ baselineCount: 0 }),
    { interactiveOnly: true },
  );
  assert.equal(belowFloor, null);
  assert.equal(undisclosed, null);
});

test('ref-refresh mode only ever reports the empty-interactive shape', () => {
  const suppressed = androidFreshnessReason(
    { snapshot: makeSnapshotState(anonymousNodes(3)), rawNodeCount: undefined },
    freshnessWindow({ baselineCount: 50 }),
    { interactiveOnly: false, mode: 'ref-refresh' },
  );
  assert.equal(suppressed, null);
});

test('a sharp node-count drop with no meaningful content reads as stale', () => {
  const reason = androidFreshnessReason(
    { snapshot: makeSnapshotState(anonymousNodes(3)), rawNodeCount: undefined },
    freshnessWindow({ baselineCount: 50 }),
    { interactiveOnly: false },
  );
  assert.equal(reason, 'sharp-drop');
});

test('a sharp drop onto a screen with real content is trusted (deliberately minimal screens)', () => {
  const reason = androidFreshnessReason(
    { snapshot: makeSnapshotState(labeledNodes(3)), rawNodeCount: undefined },
    freshnessWindow({ baselineCount: 50 }),
    { interactiveOnly: false },
  );
  assert.equal(reason, null);
});

// #4105: after a bare `back`, Android caught the Automation screen mid-transition as a 2-node
// tree: the scroll area plus the toolbar button "Navigate up", which the 21-node baseline already
// showed. Its label is chrome carried over from the screen being left, not the destination's
// content, so the drop must still read as stale.
test('a sharp drop onto leftover baseline chrome with nothing new reads as stale', () => {
  const midTransition = makeSnapshotState([
    { index: 0, type: 'ScrollView' },
    { index: 1, type: 'ImageButton', label: 'Navigate up', hittable: true },
  ]);
  const reason = androidFreshnessReason(
    { snapshot: midTransition, rawNodeCount: 2 },
    freshnessWindow({
      action: 'back',
      baselineCount: 21,
      baselineContent: [...automationBaselineNames(), 'Navigate up'],
    }),
    { interactiveOnly: true },
  );
  assert.equal(reason, 'sharp-drop');
});

test('a sharp drop onto a destination that shows content the baseline lacked is trusted', () => {
  const destination = makeSnapshotState([
    { index: 0, type: 'ScrollView' },
    { index: 1, type: 'ImageButton', label: 'Navigate up', hittable: true },
    { index: 2, type: 'TextView', label: 'Settings' },
  ]);
  const reason = androidFreshnessReason(
    { snapshot: destination, rawNodeCount: 3 },
    freshnessWindow({
      action: 'back',
      baselineCount: 21,
      baselineContent: [...automationBaselineNames(), 'Navigate up'],
    }),
    { interactiveOnly: true },
  );
  assert.equal(reason, null);
});

// A narrower capture of the SAME screen legitimately drops below the ratio with every name the
// baseline already carried (the interactive filter hides the text the broad baseline kept). Past
// the minimal-destination floor such a tree stays trusted, so steady-state captures pay no retries.
test('a sharp drop onto a settled tree of baseline-known names is trusted (scope drift)', () => {
  const names = automationBaselineNames();
  const narrower = makeSnapshotState(
    names.slice(0, 4).map((label, index) => ({
      index,
      type: 'Button',
      label,
      hittable: true,
    })),
  );
  const reason = androidFreshnessReason(
    { snapshot: narrower, rawNodeCount: 4 },
    freshnessWindow({
      action: 'back',
      baselineCount: 21,
      baselineContent: names,
    }),
    { interactiveOnly: true },
  );
  assert.equal(reason, null);
});

// #4105 in its narrowest form: the capture kept the ONE name the previous screen's toolbar shared
// with the baseline, and filled the rest of its 4 nodes with containers that name nothing. Counting
// the tree's size would call that a minimal destination; counting identified nodes does not.
test('a sharp drop onto one baseline-known name in unnamed containers reads as stale', () => {
  const names = automationBaselineNames();
  const midTransition = makeSnapshotState([
    { index: 0, type: 'ImageButton', label: names[0]!, hittable: true },
    { index: 1, type: 'FrameLayout' },
    { index: 2, type: 'LinearLayout' },
    { index: 3, type: 'ScrollView' },
  ]);
  const reason = androidFreshnessReason(
    { snapshot: midTransition, rawNodeCount: 4 },
    freshnessWindow({
      action: 'back',
      baselineCount: 21,
      baselineContent: names,
    }),
    { interactiveOnly: true },
  );
  assert.equal(reason, 'sharp-drop');
});

test('a sharp drop onto anonymous hittable controls keeps the fast path', () => {
  for (const count of [3, 4]) {
    const snapshot = makeSnapshotState(
      Array.from({ length: count }, (_, index) => ({ index, type: 'Button', hittable: true })),
    );
    const reason = androidFreshnessReason(
      { snapshot, rawNodeCount: count },
      freshnessWindow({
        action: 'back',
        baselineCount: 21,
        baselineContent: automationBaselineNames(),
      }),
      { interactiveOnly: true },
    );
    assert.equal(reason, null);
  }
});

function automationBaselineNames(): string[] {
  return labeledNodes(20, 'automation').map((node) => node.label!);
}

test('a near-identical tree after a navigation-sensitive action reads as stuck on the previous route', () => {
  const nodes = labeledNodes(20);
  const baseline = makeSnapshotState(nodes);
  const reason = androidFreshnessReason(
    { snapshot: makeSnapshotState(nodes), rawNodeCount: undefined },
    freshnessWindow({
      baselineCount: baseline.nodes.length,
      baselineSignatures: buildSnapshotSignatures(baseline.nodes),
      routeComparable: true,
    }),
    { interactiveOnly: false },
  );
  assert.equal(reason, 'stuck-route');
});

test('stuck-route never fires without a route-comparable baseline or for a non-navigation action', () => {
  const nodes = labeledNodes(20);
  const signatures = buildSnapshotSignatures(makeSnapshotState(nodes).nodes);
  const notComparable = androidFreshnessReason(
    { snapshot: makeSnapshotState(nodes), rawNodeCount: undefined },
    freshnessWindow({ baselineCount: 20, baselineSignatures: signatures, routeComparable: false }),
    { interactiveOnly: false },
  );
  const steadyStateAction = androidFreshnessReason(
    { snapshot: makeSnapshotState(nodes), rawNodeCount: undefined },
    freshnessWindow({
      action: 'type',
      baselineCount: 20,
      baselineSignatures: signatures,
      routeComparable: true,
    }),
    { interactiveOnly: false },
  );
  assert.equal(notComparable, null);
  assert.equal(steadyStateAction, null);
});

test('a genuinely new route is trusted', () => {
  const baseline = makeSnapshotState(labeledNodes(20, 'catalog'));
  const reason = androidFreshnessReason(
    { snapshot: makeSnapshotState(labeledNodes(20, 'checkout')), rawNodeCount: undefined },
    freshnessWindow({
      baselineCount: baseline.nodes.length,
      baselineSignatures: buildSnapshotSignatures(baseline.nodes),
      routeComparable: true,
    }),
    { interactiveOnly: false },
  );
  assert.equal(reason, null);
});

// --- the underlying predicates ---

test('isLikelyStaleSnapshotDrop needs both the 12-node floor and the 20% ratio', () => {
  assert.equal(isLikelyStaleSnapshotDrop(11, 0), false);
  assert.equal(isLikelyStaleSnapshotDrop(50, 10), true);
  assert.equal(isLikelyStaleSnapshotDrop(50, 11), false);
});

test('isLikelySnapshotStuckOnPreviousRoute ignores missing baselines and tiny trees', () => {
  const nodes = makeSnapshotState(labeledNodes(20)).nodes;
  assert.equal(isLikelySnapshotStuckOnPreviousRoute(undefined, nodes), false);
  assert.equal(isLikelySnapshotStuckOnPreviousRoute([], nodes), false);
  const tiny = makeSnapshotState(labeledNodes(5)).nodes;
  assert.equal(isLikelySnapshotStuckOnPreviousRoute(buildSnapshotSignatures(tiny), tiny), false);
});

test.each(['unchanged', 'selected', 'checked', 'focused', 'enabled'] as const)(
  'a cache-invalidated capture trusts a complete same-screen %s state after a press',
  (state) => {
    const baseline = makeSnapshotState(labeledNodes(40));
    const current = makeSnapshotState(labeledNodes(40));
    if (state !== 'unchanged') current.nodes[1]![state] = true;
    assert.equal(
      androidFreshnessReason(
        { snapshot: current, rawNodeCount: 40, cacheInvalidated: true },
        freshnessWindow({
          action: 'press',
          baselineCount: 40,
          baselineSignatures: buildSnapshotSignatures(baseline.nodes),
          routeComparable: true,
        }),
        { interactiveOnly: false },
      ),
      null,
    );
  },
);

test('cache invalidation does not excuse an empty or content-poor capture', () => {
  for (const interactiveOnly of [true, false]) {
    assert.equal(
      androidFreshnessReason(
        { snapshot: makeSnapshotState([]), rawNodeCount: 40, cacheInvalidated: true },
        freshnessWindow({ baselineCount: 40 }),
        { interactiveOnly },
      ),
      interactiveOnly ? 'empty-interactive' : 'sharp-drop',
    );
  }
});
