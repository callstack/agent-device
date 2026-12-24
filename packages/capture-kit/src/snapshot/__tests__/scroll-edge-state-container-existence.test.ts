import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { capture, scrollNode, windowRoot } from './scroll-edge-state-fixtures.ts';

// ---------------------------------------------------------------------------
// analyzeScrollEdgeState (private) exercised through captureScrollEdgeState:
// empty snapshot / no scrollable container
// ---------------------------------------------------------------------------

test('captureScrollEdgeState: empty node list reports emptySnapshot and cannot scroll', async () => {
  const state = await capture([]);
  assert.deepEqual(state, { canScroll: false, emptySnapshot: true });
});

test('captureScrollEdgeState: no scrollable node anywhere yields a null container', async () => {
  const nodes = [
    windowRoot(),
    {
      ref: 'e2',
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Tap me',
      rect: { x: 20, y: 40, width: 100, height: 40 },
    },
  ];
  const state = await capture(nodes);
  assert.equal(state.canScroll, false);
  assert.equal(state.emptySnapshot, false);
  assert.equal(state.scope, undefined);
});

test('captureScrollEdgeState: a scrollable node with a zero-width rect does not count as a container', async () => {
  const nodes = [
    windowRoot(),
    scrollNode(1, { hiddenContentBelow: true, rect: { x: 0, y: 100, width: 0, height: 600 } }),
  ];
  const state = await capture(nodes);
  assert.equal(state.canScroll, false);
  assert.equal(state.scope, undefined);
});

test('captureScrollEdgeState: a scrollable node with a zero-height rect does not count as a container', async () => {
  const nodes = [
    windowRoot(),
    scrollNode(1, { hiddenContentBelow: true, rect: { x: 0, y: 100, width: 400, height: 0 } }),
  ];
  const state = await capture(nodes);
  assert.equal(state.canScroll, false);
  assert.equal(state.scope, undefined);
});

test('captureScrollEdgeState: a plain view that reports hidden content is a container', async () => {
  const nodes = [
    windowRoot(),
    scrollNode(1, {
      type: 'android.view.View',
      identifier: 'messages',
      hiddenContentBelow: true,
      rect: { x: 0, y: 100, width: 400, height: 600 },
    }),
  ];
  const state = await capture(nodes);
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'messages');
});

test('captureScrollEdgeState: a plain view without hidden content is not a container', async () => {
  const nodes = [
    windowRoot(),
    scrollNode(1, {
      type: 'android.view.View',
      identifier: 'filters',
      rect: { x: 0, y: 100, width: 400, height: 60 },
    }),
  ];
  const state = await capture(nodes);
  assert.equal(state.canScroll, false);
  assert.equal(state.scope, undefined);
});

test('captureScrollEdgeState: a plain view with a zero-height rect is not a container', async () => {
  const nodes = [
    windowRoot(),
    scrollNode(1, {
      type: 'android.view.View',
      hiddenContentBelow: true,
      rect: { x: 0, y: 100, width: 400, height: 0 },
    }),
  ];
  assert.equal((await capture(nodes)).canScroll, false);
});

const PLAIN = 'android.view.View';
const NATIVE = 'android.widget.ScrollView';

const SMALL = { x: 0, y: 200, width: 400, height: 299 };
const HALF = { x: 0, y: 200, width: 400, height: 300 };
const WHOLE = { x: 0, y: 100, width: 400, height: 600 };

function hiddenAt(edge: 'top' | 'bottom'): Partial<SnapshotNode> {
  return edge === 'top' ? { hiddenContentAbove: true } : { hiddenContentBelow: true };
}

function nested(outer: Partial<SnapshotNode>, inner: Partial<SnapshotNode> = {}): SnapshotNode[] {
  return [
    { ...windowRoot(), type: 'android.widget.FrameLayout', kind: 'group' },
    scrollNode(1, { identifier: 'outer', ...outer }),
    scrollNode(2, {
      parentIndex: 1,
      type: PLAIN,
      identifier: 'inner',
      hiddenContentBelow: true,
      rect: HALF,
      ...inner,
    }),
  ];
}

test.each([
  { outer: NATIVE, inner: PLAIN, rect: HALF, scope: 'outer' },
  { outer: NATIVE, inner: PLAIN, rect: WHOLE, scope: 'outer' },
  { outer: PLAIN, inner: PLAIN, rect: HALF, scope: 'outer' },
  { outer: PLAIN, inner: PLAIN, rect: WHOLE, scope: 'outer' },
  { outer: PLAIN, inner: NATIVE, rect: SMALL, scope: 'outer' },
  { outer: PLAIN, inner: NATIVE, rect: HALF, scope: 'inner' },
  { outer: PLAIN, inner: NATIVE, rect: WHOLE, scope: 'inner' },
  { outer: NATIVE, inner: NATIVE, rect: SMALL, scope: 'inner' },
])(
  'captureScrollEdgeState: $outer at its bottom, $inner of height $rect.height inside, scrolls the $scope',
  async ({ outer, inner, rect, scope }) => {
    const state = await capture(
      nested({ type: outer, hiddenContentAbove: true }, { type: inner, rect }),
    );
    assert.equal(state.scope, scope);
    assert.equal(state.canScroll, scope === 'inner');
  },
);

test('captureScrollEdgeState: a page under a fixed header scrolls up on the first page of a pager', async () => {
  const state = await capture(
    nested(
      { type: PLAIN, hiddenContentBelow: true },
      {
        type: NATIVE,
        hiddenContentAbove: true,
        hiddenContentBelow: undefined,
        rect: { x: 0, y: 160, width: 400, height: 540 },
      },
    ),
    'top',
  );
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'inner');
});

test('captureScrollEdgeState: a plain view inside a pager that has no vertical edge is a container', async () => {
  const state = await capture(nested({ type: 'androidx.viewpager.widget.ViewPager' }));
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'inner');
});

test.each([
  { edge: 'bottom', back: 'top', rect: WHOLE },
  { edge: 'top', back: 'bottom', rect: { x: 0, y: 160, width: 400, height: 540 } },
] as const)(
  'captureScrollEdgeState: a named pager at its $edge continues with the page inside it',
  async ({ edge, back, rect }) => {
    const state = await capture(
      nested(
        { type: PLAIN, ...hiddenAt(back) },
        {
          type: NATIVE,
          identifier: undefined,
          hiddenContentBelow: undefined,
          ...hiddenAt(edge),
          rect,
        },
      ),
      edge,
      { preferredScope: 'outer' },
    );
    assert.equal(state.canScroll, true);
    assert.deepEqual(state.containerRect, rect);
  },
);

test('captureScrollEdgeState: a named pager with pages left stays the container', async () => {
  const state = await capture(
    nested({ type: PLAIN, hiddenContentBelow: true }, { type: NATIVE, rect: WHOLE }),
    'bottom',
    { preferredScope: 'outer' },
  );
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'outer');
});

test('captureScrollEdgeState: a named native scroll view at its bottom stays the container', async () => {
  const state = await capture(
    nested({ type: NATIVE, hiddenContentAbove: true }, { type: NATIVE }),
    'bottom',
    { preferredScope: 'outer' },
  );
  assert.equal(state.canScroll, false);
  assert.equal(state.scope, 'outer');
});

const UPPER = { x: 0, y: 100, width: 400, height: 400 };
const LOWER = { x: 0, y: 500, width: 400, height: 200 };

function beside(upper: Partial<SnapshotNode>, lower: Partial<SnapshotNode>): SnapshotNode[] {
  return [
    { ...windowRoot(), type: 'android.widget.FrameLayout', kind: 'group' },
    scrollNode(1, { identifier: 'upper', rect: UPPER, ...upper }),
    scrollNode(2, { identifier: 'lower', rect: LOWER, ...lower }),
  ];
}

test.each([
  { name: 'a native form at its bottom', upper: NATIVE, lower: PLAIN },
  { name: 'the larger of two lists at its bottom', upper: PLAIN, lower: PLAIN },
])('captureScrollEdgeState: $name ignores the list beside it', async ({ upper, lower }) => {
  const nodes = beside(
    { type: upper, hiddenContentAbove: true },
    { type: lower, hiddenContentBelow: true },
  );
  for (const target of [{}, { preferredScope: 'upper' }]) {
    const state = await capture(nodes, 'bottom', target);
    assert.equal(state.canScroll, false);
    assert.equal(state.scope, 'upper');
  }
});

test('captureScrollEdgeState: a native form keeps the scroll beside a larger list', async () => {
  const state = await capture(
    beside({ type: PLAIN, hiddenContentBelow: true }, { type: NATIVE, hiddenContentBelow: true }),
  );
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'lower');
});

test('captureScrollEdgeState: a list scrolls beside a native view without a vertical edge', async () => {
  const state = await capture(
    beside(
      { type: PLAIN, hiddenContentBelow: true },
      { type: 'android.widget.HorizontalScrollView' },
    ),
  );
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'upper');
});

test('captureScrollEdgeState: a native form beside a list leaves the native box in that list alone', async () => {
  const state = await capture([
    ...beside(
      { type: PLAIN, hiddenContentBelow: true },
      { type: NATIVE, hiddenContentAbove: true },
    ),
    scrollNode(3, {
      parentIndex: 1,
      type: NATIVE,
      identifier: 'box',
      hiddenContentBelow: true,
      rect: { x: 0, y: 200, width: 400, height: 100 },
    }),
  ]);
  assert.equal(state.canScroll, true);
  assert.equal(state.scope, 'box');
});
