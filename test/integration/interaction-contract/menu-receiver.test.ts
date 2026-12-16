import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const button = { x: 268, y: 130, width: 122, height: 36 };
const menu = { identifier: 'league.page', label: 'Portfolio' };
// Independent captures can round in opposite directions, each one point from the button.
const wrapper = { ...button, x: 267 };
const hit = { ...menu, rect: { ...button, x: 269 } };

for (const [scenario, parentRect, receiver, admitted] of [
  ['identified wrapper within rounding tolerance', wrapper, hit, true],
  [
    'same-label overlay without an identifier',
    wrapper,
    { label: menu.label, rect: hit.rect },
    false,
  ],
  ['shifted wrapper', { ...wrapper, x: 266 }, hit, false],
  ['shifted hit', wrapper, { ...hit, rect: { ...button, x: 270 } }, false],
] as const) {
  test(`anonymous menu child: ${scenario}`, async () => {
    const nodes = [
      FIRST_SCREEN_NODES[0],
      { index: 1, parentIndex: 0, type: 'PopUpButton', ...menu, rect: parentRect },
      { index: 2, parentIndex: 1, type: 'Button', rect: button, hittable: true },
    ];
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(nodes),
        {
          command: 'ios.runner.touchReceiver',
          result: {
            receiverRead: 'measured',
            receiverChain: [receiver],
          },
        },
        ...(admitted ? [runnerTapEntry({})] : []),
      ],
      async (daemon, transcript) => {
        assertRpcOk(await daemon.callCommand('snapshot'));
        const result = await daemon.callCommand('press', ['@e3']);
        if (admitted) {
          assertRpcOk(result);
        } else {
          const details = result.json?.error?.data?.details;
          assert.equal(details?.reason, 'target_covered', JSON.stringify(result.json));
          assert.equal(details?.dispatched, 'no');
        }
        assert.equal(
          transcript.calls.filter((call) => call.command === 'ios.runner.tap').length,
          Number(admitted),
        );
      },
    );
  });
}
