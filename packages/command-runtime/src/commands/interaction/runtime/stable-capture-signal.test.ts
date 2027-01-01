import assert from 'node:assert/strict';
import { test } from 'vitest';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import {
  createChangingNodeTracker,
  stableCaptureSignal,
  stableCaptureSignalsEqual,
} from './stable-capture-signal.ts';
import { elementSettingsSnapshot } from './stable-capture.fixtures.ts';

function snapshot(jitter: number, hiddenY: number) {
  return makeSnapshotState(
    [
      {
        index: 0,
        depth: 0,
        type: 'Application',
        label: 'Element',
        rect: { x: 0, y: 0, width: 402, height: 874 },
        hittable: false,
      },
      {
        index: 1,
        depth: 1,
        parentIndex: 0,
        type: 'ScrollView',
        rect: { x: 0, y: 96, width: 402, height: 700 },
        hittable: true,
      },
      {
        index: 2,
        depth: 2,
        parentIndex: 1,
        type: 'Button',
        label: 'Profile',
        rect: { x: 17 + jitter, y: 120, width: 44, height: 44 },
        hittable: true,
      },
      {
        index: 3,
        depth: 2,
        parentIndex: 1,
        type: 'Button',
        label: 'Theme',
        rect: { x: 16, y: hiddenY, width: 360, height: 44 },
        hittable: false,
      },
    ],
    {
      backend: 'xctest',
      snapshotQuality: {
        state: 'recovered',
        backend: 'private-ax',
        reasonCode: 'deferred',
        reason: 'penalty',
      },
    },
  );
}

test('private-ax stability ignores offscreen churn', () => {
  assert.equal(
    stableCaptureSignalsEqual(
      stableCaptureSignal(snapshot(0, 900)),
      stableCaptureSignal(snapshot(0, 980)),
    ),
    true,
  );
});

test('private-ax stability tolerates one-pixel geometry jitter', () => {
  assert.equal(
    stableCaptureSignalsEqual(
      stableCaptureSignal(snapshot(0, 900)),
      stableCaptureSignal(snapshot(1, 900)),
    ),
    true,
  );
});

test('regular snapshot stability ignores offscreen scroll-descendant churn', () => {
  assert.equal(
    stableCaptureSignalsEqual(
      stableCaptureSignal(elementSettingsSnapshot([1_138, 1_423, 2_144, 2_434])),
      stableCaptureSignal(elementSettingsSnapshot([1_187, 1_423, 1_858, 2_144, 2_261])),
    ),
    true,
  );
});

test('capture backend transitions reset otherwise identical visible semantics', () => {
  const tree = snapshot(0, 700);
  const privateAx = snapshot(0, 700);
  tree.snapshotQuality = { state: 'healthy', backend: 'tree' };
  privateAx.snapshotQuality = { state: 'recovered', backend: 'private-ax' };

  assert.equal(
    stableCaptureSignalsEqual(stableCaptureSignal(tree), stableCaptureSignal(privateAx)),
    false,
  );
});

test('non-iOS captures retain their backend-owned node projection', () => {
  const left = snapshot(0, 900);
  const right = snapshot(0, 980);
  left.backend = 'android';
  right.backend = 'android';

  assert.equal(
    stableCaptureSignalsEqual(stableCaptureSignal(left), stableCaptureSignal(right)),
    false,
  );
});

test('stable semantic projection stays linear on large scroll trees', () => {
  const state = elementSettingsSnapshot(
    Array.from({ length: 256 }, (_, offset) => 900 + offset * 49),
  );
  let nodeReads = 0;
  state.nodes = new Proxy(state.nodes, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) nodeReads += 1;
      return Reflect.get(target, property, receiver);
    },
  });

  const signal = stableCaptureSignal(state);

  assert.equal(signal.nodes.length, 3);
  assert.ok(
    nodeReads <= state.nodes.length * 20,
    `projected ${state.nodes.length} nodes with ${nodeReads} node reads`,
  );
});

test('stable semantic projection stays linear on flat XCTest trees', () => {
  const state = makeSnapshotState(
    [
      {
        index: 0,
        depth: 0,
        type: 'Application',
        rect: { x: 0, y: 0, width: 402, height: 874 },
      },
      ...Array.from({ length: 256 }, (_, offset) => ({
        index: offset + 1,
        depth: 1,
        parentIndex: 0,
        type: 'Button',
        label: `Button ${offset}`,
        rect: { x: 16, y: 900 + offset * 49, width: 360, height: 44 },
      })),
    ],
    { backend: 'xctest', snapshotQuality: { state: 'healthy', backend: 'tree' } },
  );
  let nodeReads = 0;
  state.nodes = new Proxy(state.nodes, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) nodeReads += 1;
      return Reflect.get(target, property, receiver);
    },
  });

  assert.equal(stableCaptureSignal(state).nodes.length, 1);
  assert.ok(
    nodeReads <= state.nodes.length * 20,
    `projected ${state.nodes.length} nodes with ${nodeReads} node reads`,
  );
});

test('sub-pixel geometry is quantized before the band, so the band stays in whole pixels', () => {
  // The band this loop runs is measured in whole pixels: the two captures sit 1.89 px apart raw and
  // one apart once quantized, and the straddle is what keeps the comparison honest — dropping the
  // quantization would restart the quiet window on a pair this loop has always called at rest.
  assert.equal(
    stableCaptureSignalsEqual(
      stableCaptureSignal(snapshot(0.51, 900)),
      stableCaptureSignal(snapshot(2.4, 900)),
    ),
    true,
  );
  assert.equal(
    stableCaptureSignalsEqual(
      stableCaptureSignal(snapshot(0.51, 900)),
      stableCaptureSignal(snapshot(3.4, 900)),
    ),
    false,
  );
});

test('regular snapshot stability preserves rounded geometry tolerance', () => {
  const left = snapshot(0, 900);
  const right = snapshot(0.6, 900);
  left.snapshotQuality = { state: 'healthy', backend: 'tree' };
  right.snapshotQuality = { state: 'healthy', backend: 'tree' };
  assert.equal(
    stableCaptureSignalsEqual(stableCaptureSignal(left), stableCaptureSignal(right)),
    true,
  );
});

test('a semantic identity change is never stable', () => {
  const changed = snapshot(0, 900);
  changed.nodes[2]!.label = 'Settings';
  assert.equal(
    stableCaptureSignalsEqual(stableCaptureSignal(snapshot(0, 900)), stableCaptureSignal(changed)),
    false,
  );
});

test('a semantic value change is never stable', () => {
  const changed = snapshot(0, 900);
  changed.nodes[2]!.value = 'Enabled';
  assert.equal(
    stableCaptureSignalsEqual(stableCaptureSignal(snapshot(0, 900)), stableCaptureSignal(changed)),
    false,
  );
});

test('semantic whitespace changes do not restart the stability window', () => {
  const padded = snapshot(0, 900);
  padded.nodes[2]!.label = ' Profile ';
  padded.nodes[2]!.identifier = ' profile-button ';
  padded.nodes[2]!.value = ' Enabled ';
  const trimmed = snapshot(0, 900);
  trimmed.nodes[2]!.label = 'Profile';
  trimmed.nodes[2]!.identifier = 'profile-button';
  trimmed.nodes[2]!.value = 'Enabled';

  assert.equal(
    stableCaptureSignalsEqual(stableCaptureSignal(padded), stableCaptureSignal(trimmed)),
    true,
  );
});

test('geometry movement beyond the stability tolerance is never stable', () => {
  assert.equal(
    stableCaptureSignalsEqual(
      stableCaptureSignal(snapshot(0, 900)),
      stableCaptureSignal(snapshot(3, 900)),
    ),
    false,
  );
});

test('changing node tracker names only nodes that kept changing and ignores 1px jitter', () => {
  const frame = (tick: string, jitter: number) =>
    stableCaptureSignal(
      makeSnapshotState([
        {
          index: 0,
          depth: 0,
          type: 'Application',
          label: 'App',
          rect: { x: 0, y: 0, width: 390, height: 844 },
        },
        {
          index: 1,
          depth: 1,
          parentIndex: 0,
          type: 'Button',
          label: 'Pause',
          rect: { x: 20 + jitter, y: 200, width: 100, height: 44 },
        },
        {
          index: 2,
          depth: 1,
          parentIndex: 0,
          type: 'StaticText',
          label: tick,
          rect: { x: 20, y: 100, width: 80, height: 30 },
        },
      ]),
    );

  const tracker = createChangingNodeTracker();
  const s1 = frame('00:01', 0);
  const s2 = frame('00:02', 1);
  const s3 = frame('00:03', 0);
  tracker.recordTransition(s1, s2);
  tracker.recordTransition(s2, s3);

  assert.deepEqual(tracker.topNodes(), [{ label: '00:03' }]);
});

test('changing node tracker excludes one-time navigation nodes once a timer keeps ticking', () => {
  const preNav = stableCaptureSignal(
    makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Button',
        label: 'Start',
        rect: { x: 20, y: 200, width: 100, height: 44 },
      },
    ]),
  );
  const postNav = (timerLabel: string, spinnerLabel: string) =>
    stableCaptureSignal(
      makeSnapshotState([
        {
          index: 0,
          depth: 0,
          type: 'StaticText',
          label: 'Focus',
          rect: { x: 20, y: 40, width: 120, height: 30 },
        },
        {
          index: 1,
          depth: 0,
          type: 'Button',
          label: 'Stop',
          rect: { x: 20, y: 200, width: 100, height: 44 },
        },
        {
          index: 2,
          depth: 0,
          type: 'StaticText',
          label: timerLabel,
          rect: { x: 20, y: 100, width: 80, height: 30 },
        },
        {
          index: 3,
          depth: 0,
          type: 'StaticText',
          label: spinnerLabel,
          rect: { x: 120, y: 100, width: 80, height: 30 },
        },
      ]),
    );

  const tracker = createChangingNodeTracker();
  const s1 = postNav('00:01', 'Sync 1');
  const s2 = postNav('00:02', 'Sync 1');
  const s3 = postNav('00:02', 'Sync 2');
  const s4 = postNav('00:03', 'Sync 2');
  tracker.recordTransition(preNav, s1);
  tracker.recordTransition(s1, s2);
  tracker.recordTransition(s2, s3);
  tracker.recordTransition(s3, s4);

  assert.deepEqual(tracker.topNodes(), [{ label: '00:03' }, { label: 'Sync 2' }]);
});

test('changing node tracker caps output to the first five nodes in frequency and tree order', () => {
  const frame = (tick: number) =>
    stableCaptureSignal(
      makeSnapshotState(
        Array.from({ length: 8 }, (_, index) => ({
          index,
          depth: 0,
          type: 'StaticText',
          label: `Counter ${index + 1}: ${tick}`,
          rect: { x: 0, y: index * 30, width: 120, height: 24 },
        })),
      ),
    );

  const tracker = createChangingNodeTracker();
  const s1 = frame(1);
  const s2 = frame(2);
  const s3 = frame(3);
  tracker.recordTransition(s1, s2);
  tracker.recordTransition(s2, s3);

  const result = tracker.topNodes();
  assert.equal(result.length, 5);
  assert.deepEqual(result, [
    { label: 'Counter 1: 3' },
    { label: 'Counter 2: 3' },
    { label: 'Counter 3: 3' },
    { label: 'Counter 4: 3' },
    { label: 'Counter 5: 3' },
  ]);
});

test('changing node tracker shortens long labels with buildTextPreview and skips unlabeled nodes', () => {
  const frame = (suffix: string) =>
    stableCaptureSignal(
      makeSnapshotState([
        {
          index: 0,
          depth: 0,
          type: 'StaticText',
          label: `A very long streaming transcript line that keeps growing ${suffix}`,
          rect: { x: 0, y: 0, width: 320, height: 40 },
        },
        {
          index: 1,
          depth: 0,
          type: 'Image',
          rect: { x: 0, y: suffix === '1' ? 50 : 90, width: 40, height: 40 },
        },
      ]),
    );

  const tracker = createChangingNodeTracker();
  tracker.recordTransition(frame('1'), frame('2'));

  assert.deepEqual(tracker.topNodes(), [
    { label: 'A very long streaming transcript line that ke...' },
  ]);
});

test('changing node tracker reports blinking nodes that disappear on the last transition', () => {
  const visible = stableCaptureSignal(
    makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Button',
        label: 'Pause',
        rect: { x: 0, y: 0, width: 100, height: 40 },
      },
      {
        index: 1,
        depth: 0,
        type: 'StaticText',
        label: 'Live',
        rect: { x: 0, y: 50, width: 60, height: 20 },
      },
    ]),
  );
  const hidden = stableCaptureSignal(
    makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Button',
        label: 'Pause',
        rect: { x: 0, y: 0, width: 100, height: 40 },
      },
    ]),
  );

  const tracker = createChangingNodeTracker();
  tracker.recordTransition(hidden, visible);
  tracker.recordTransition(visible, hidden);

  assert.deepEqual(tracker.topNodes(), [{ label: 'Live' }]);
});

test('changing node tracker ignores pure backend switches and resets cleanly', () => {
  const tree = snapshot(0, 700);
  const privateAx = snapshot(0, 700);
  tree.snapshotQuality = { state: 'healthy', backend: 'tree' };
  privateAx.snapshotQuality = { state: 'recovered', backend: 'private-ax' };

  const tracker = createChangingNodeTracker();
  tracker.recordTransition(stableCaptureSignal(tree), stableCaptureSignal(privateAx));
  assert.deepEqual(tracker.topNodes(), []);

  const changed = snapshot(0, 700);
  changed.nodes[2]!.label = 'Updated';
  tracker.recordTransition(stableCaptureSignal(tree), stableCaptureSignal(changed));
  assert.equal(tracker.topNodes().length, 1);

  tracker.reset();
  assert.deepEqual(tracker.topNodes(), []);
});
