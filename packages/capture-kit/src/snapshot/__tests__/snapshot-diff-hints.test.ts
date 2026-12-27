import { expect, test } from 'vitest';
import { buildSnapshotState } from '../../snapshot-state.ts';
import { buildSnapshotDiff } from '../snapshot-diff.ts';

function capture(width: number, toolbarY = 90) {
  return buildSnapshotState(
    {
      backend: 'android',
      producer: 'android-uiautomator',
      nodes: [
        {
          index: 0,
          depth: 0,
          type: 'Button',
          label: 'View all',
          rect: { x: 0, y: 0, width, height: 44 },
        },
        {
          index: 1,
          depth: 0,
          type: 'Toolbar',
          label: 'Tools',
          rect: { x: 0, y: toolbarY, width: 300, height: 50 },
        },
      ],
    },
    undefined,
  ).nodes;
}

const button = '@e1 [button] "View all"';

test.each([
  { hint: 'unmeasured', width: 0, toolbarY: 90 },
  { hint: 'covered', width: 100, toolbarY: 0 },
])('snapshot diff shows when a button becomes $hint', ({ hint, width, toolbarY }) => {
  const diff = buildSnapshotDiff(capture(100), capture(width, toolbarY));
  expect(diff.summary).toEqual({ additions: 1, removals: 1, unchanged: 1 });
  expect(diff.lines.slice(0, 2)).toEqual([
    { kind: 'removed', text: button },
    { kind: 'added', text: `${button} [${hint}]` },
  ]);
});

test('a flattened diff includes the current ref when a toolbar uncovers the button', () => {
  const previous = capture(100, 0);
  previous[0]!.ref = 'e7';
  const diff = buildSnapshotDiff(previous, capture(100), { flatten: true, withRefs: true });
  expect(diff.lines.slice(0, 2)).toEqual([
    { kind: 'removed', text: '@e7 [button] "View all" [covered]' },
    { kind: 'added', text: button, ref: 'e1' },
  ]);
});

test('moving the toolbar without changing coverage leaves both lines unchanged', () => {
  const diff = buildSnapshotDiff(capture(100), capture(100, 120));
  expect(diff.summary).toEqual({ additions: 0, removals: 0, unchanged: 2 });
});

test('a duplicate presentation hint still prints and compares as one marker', () => {
  const current = capture(0);
  current[0]!.presentationHints = ['unmeasured', 'unmeasured'];
  const diff = buildSnapshotDiff(capture(0), current);
  expect(diff.lines[0]).toEqual({ kind: 'unchanged', text: `${button} [unmeasured]` });
});
