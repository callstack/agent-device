import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const screen = FIRST_SCREEN_NODES[0]!.rect;
const row = { x: 16, y: 555, width: 370, height: 52 };
const general = { identifier: 'com.apple.settings.general', label: 'General', rect: row };
const blocker = { ...general, identifier: 'blocker' };
const inner = { x: 180, y: 560, width: 40, height: 40 };

const kept = [
  { ...FIRST_SCREEN_NODES[0]!, depth: 0 },
  { index: 1, depth: 1, parentIndex: 0, type: 'CollectionView', label: 'List', rect: screen },
  {
    index: 2,
    depth: 2,
    parentIndex: 1,
    type: 'Cell',
    label: 'Accessibility',
    rect: { ...row, y: 503 },
  },
  { index: 3, depth: 2, parentIndex: 1, type: 'Cell', label: 'General', rect: row },
];
const button = { index: 4, depth: 3, parentIndex: 3, type: 'Button', hittable: true, ...general };

for (const [scenario, cut, hit, admitted] of [
  ['the button cut from the row', [button], general, true],
  ['a button the complete tree lacks', [], general, false],
  ['a button cut from the neighboring row', [{ ...button, parentIndex: 2 }], general, false],
  ['a blocker over the row and its cut button', [button], blocker, false],
  [
    'a smaller control cut from the row',
    [{ ...button, rect: inner }],
    { ...general, rect: inner },
    false,
  ],
  [
    'the button of one of two rows that look the same',
    [button, { ...kept[3], index: 5 }],
    general,
    false,
  ],
] as const) {
  test(`depth-limited row: ${scenario}`, async () => {
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(kept, {
          qualityPayload: { nodes: [...kept, ...cut], truncated: false },
        }),
        {
          command: 'ios.runner.touchReceiver',
          result: {
            receiverRead: 'measured',
            receiverChain: [hit, { rect: row }, { identifier: 'list', rect: screen }],
          },
        },
        ...(admitted ? [runnerTapEntry({})] : []),
      ],
      async (daemon, transcript) => {
        assertRpcOk(await daemon.callCommand('snapshot', [], { snapshotDepth: 2 }));
        const result = await daemon.callCommand('press', ['@e4']);
        if (admitted) {
          assertRpcOk(result);
        } else {
          const details = result.json?.error?.data?.details;
          assert.equal(details?.reason, 'target_covered', JSON.stringify(result.json));
          assert.equal(details?.dispatched, 'no');
        }
        assert.deepEqual(
          transcript.calls.map(({ command }) => command),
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
