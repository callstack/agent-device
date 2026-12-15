import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const rect = { x: 268, y: 130, width: 122, height: 36 };
const menu = { identifier: 'league.page', label: 'Portfolio', rect };
const nodes = [
  FIRST_SCREEN_NODES[0],
  { index: 1, parentIndex: 0, type: 'PopUpButton', ...menu },
  { index: 2, parentIndex: 1, type: 'Button', rect, hittable: true },
];

for (const identified of [false, true]) {
  test(`anonymous menu child requires the live wrapper identifier (identified=${identified})`, async () => {
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(nodes),
        {
          command: 'ios.runner.touchReceiver',
          result: {
            receiverRead: 'measured',
            receiverChain: [identified ? menu : { label: menu.label, rect }],
          },
        },
        ...(identified ? [runnerTapEntry({})] : []),
      ],
      async (daemon, transcript) => {
        assertRpcOk(await daemon.callCommand('snapshot'));
        const result = await daemon.callCommand('press', ['@e3']);
        if (identified) {
          assertRpcOk(result);
        } else {
          const details = result.json?.error?.data?.details;
          assert.equal(details?.reason, 'target_covered', JSON.stringify(result.json));
          assert.equal(details?.dispatched, 'no');
        }
        assert.equal(
          transcript.calls.filter((call) => call.command === 'ios.runner.tap').length,
          Number(identified),
        );
      },
    );
  });
}
