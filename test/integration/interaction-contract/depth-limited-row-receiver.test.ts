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
const complete = [...cut, button];

// The hit and four anonymous ancestors recorded in Settings on iOS 27.3 (#5914).
for (const [scenario, tree, receiver, admitted] of [
  ['own button', complete, hit, true],
  ['missing button', cut, hit, false],
  ['neighbor owns the button', [...cut, { ...button, parentIndex: neighbor.index }], hit, false],
  ['new overlay', complete, { ...hit, identifier: 'overlay' }, false],
  ['changed label', complete, { ...hit, label: 'Overlay' }, false],
  ['smaller frame', complete, { ...hit, rect: { ...rect, height: 40 } }, false],
] as const) {
  test(`depth-limited iOS row ref: ${scenario}`, async () => {
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(cut, { qualityPayload: { nodes: tree, truncated: false } }),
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
            snapshotDepth: 2,
            snapshotInteractiveOnly: true,
          }),
        );
        const result = await daemon.callCommand('press', ['@e3']);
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
