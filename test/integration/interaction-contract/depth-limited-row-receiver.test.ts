import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const screen = { x: 0, y: 0, width: 402, height: 874 };
const rect = { x: 16, y: 755, width: 370, height: 52 };
const hit = { identifier: 'com.apple.settings.general', label: 'General', rect };
const list = { identifier: 'com.apple.settings.sidebar.collectionView', rect: screen };
const root = { index: 0, depth: 0, type: 'Application', label: 'Settings', rect: screen };
const collection = { index: 1, parentIndex: 0, depth: 1, type: 'CollectionView', ...list };
const cell = {
  index: 2,
  parentIndex: 1,
  depth: 2,
  type: 'Cell',
  label: hit.label,
  rect,
  hittable: true,
};
const neighbor = { ...cell, index: 3, label: 'Accessibility', rect: { ...rect, y: 703 } };
const cut = [root, collection, cell, neighbor];
const button = { index: 4, parentIndex: 2, depth: 3, type: 'Button', ...hit, hittable: true };
const complete = [root, collection, cell, { ...button, index: 3 }, { ...neighbor, index: 4 }];
const titledRow = [
  root,
  collection,
  { ...cell, label: undefined },
  { index: 3, parentIndex: 2, depth: 3, type: 'StaticText', label: hit.label, rect },
  { index: 4, parentIndex: 1, depth: 2, type: 'Other', label: 'Pane', rect: screen },
  { index: 5, parentIndex: 4, depth: 3, type: 'CollectionView', rect: screen },
];
const otherRow = { ...cell, index: 6, parentIndex: 5, depth: 4 };
const linkRow = [
  root,
  collection,
  cell,
  { ...button, index: 3, type: 'Link', identifier: 'link' },
  { index: 4, parentIndex: 2, depth: 3, type: 'Other', label: 'Container', rect, hittable: false },
];

function snapshot(
  tree: readonly unknown[],
  view: readonly { depth: number }[] = cut,
  truncated = false,
  qualityTruncated = false,
) {
  return {
    entry: runnerSnapshotEntry(view, {
      truncated,
      qualityPayload: { nodes: tree, truncated: qualityTruncated },
    }),
    depth: Math.max(...view.map((node) => node.depth)),
  };
}

// The hit and four anonymous ancestors recorded in Settings on iOS 27.3 (#5914).
for (const [scenario, { entry, depth }, receiver, admitted] of [
  ['own button', snapshot(complete), hit, true],
  ['missing button', snapshot(cut), hit, false],
  [
    'normalized names and fractional frame',
    snapshot(complete),
    {
      ...hit,
      identifier: '  com.apple.settings.general  ',
      label: 'General\n',
      rect: { ...rect, x: rect.x + 0.25 },
    },
    true,
  ],
  ['ambiguous cell', snapshot([...complete, { ...cell, index: 5 }]), hit, false],
  ['ambiguous button', snapshot([...complete, { ...button, index: 5 }]), hit, false],
  ['truncated complete tree', snapshot(complete, cut, false, true), hit, false],
  [
    'neighbor owns the button',
    snapshot([...cut, { ...button, parentIndex: neighbor.index }]),
    hit,
    false,
  ],
  [
    'different button inside the row',
    snapshot([
      root,
      collection,
      cell,
      { ...button, index: 3, identifier: 'delete', label: 'Delete' },
      { ...neighbor, index: 4 },
    ]),
    { ...hit, identifier: 'delete', label: 'Delete' },
    false,
  ],
  [
    'smaller button inside the row',
    snapshot([
      root,
      collection,
      cell,
      { ...button, index: 3, rect: { ...rect, x: 100, width: 200 } },
      { ...neighbor, index: 4 },
    ]),
    { ...hit, rect: { ...rect, x: 100, width: 200 } },
    false,
  ],
  ['new overlay', snapshot(complete), { ...hit, identifier: 'overlay' }, false],
  ['changed label', snapshot(complete), { ...hit, label: 'Overlay' }, false],
  ['smaller frame', snapshot(complete), { ...hit, rect: { ...rect, height: 40 } }, false],
  ['truncated capture', snapshot(complete, cut, true), hit, false],
  [
    'title promoted on a different row',
    snapshot(
      [...titledRow, otherRow, { ...button, index: 7, parentIndex: 6, depth: 5 }],
      titledRow,
    ),
    hit,
    false,
  ],
  [
    'ref resolves to an identified link',
    snapshot([...linkRow, { ...button, index: 5, parentIndex: 4, depth: 4 }], linkRow),
    hit,
    false,
  ],
] as const) {
  test(`depth-limited iOS row ref: ${scenario}`, async () => {
    await withIosContractDaemon(
      [
        entry,
        {
          command: 'ios.runner.touchReceiver',
          result: {
            receiverRead: 'measured',
            receiverChain: [receiver, { rect }, { rect }, { rect }, { rect }, list],
          },
        },
        ...(admitted ? [runnerTapEntry({})] : []),
      ],
      async (daemon, transcript) => {
        assertRpcOk(
          await daemon.callCommand('snapshot', [], {
            snapshotDepth: depth,
            snapshotInteractiveOnly: true,
          }),
        );
        const result = await daemon.callCommand('press', ['@e3']);
        assert.doesNotMatch(JSON.stringify(result.json), /"completeTree"/);
        if (admitted) {
          assertRpcOk(result);
        } else {
          const details = result.json?.error?.data?.details;
          assert.equal(details?.reason, 'target_covered', JSON.stringify(result.json));
          assert.equal(details?.dispatched, 'no');
        }
        assert.deepEqual(
          transcript.calls.map((call) => call.command),
          [
            'ios.runner.snapshot',
            'ios.runner.touchReceiver',
            ...(admitted ? ['ios.runner.tap'] : []),
          ],
        );
      },
    );
  });
}
