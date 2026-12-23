import assert from 'node:assert/strict';
import { aroundEach, describe, test } from 'vitest';
import {
  PROVIDER_SCENARIO_SETUP_TIMEOUT_MS,
  type ProviderScenarioHarness,
} from '../provider-scenarios/harness.ts';
import type { ProviderScenarioTranscript } from '../provider-scenarios/transcript.ts';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const button = { x: 268, y: 130, width: 122, height: 36 };
const menu = { identifier: 'league.page', label: 'Portfolio' };
// Independent captures can round in opposite directions, each one point from the button.
const wrapper = { ...button, x: 267 };
const hit = { ...menu, rect: { ...button, x: 269 } };

const child = { rect: { ...button } };
const overlay = { label: menu.label, rect: hit.rect };
for (const [scenario, parentRect, receiverChain, admitted] of [
  ['identified wrapper within rounding tolerance', wrapper, [hit], true],
  ['anonymous child immediately inside the identified wrapper', wrapper, [child, hit], true],
  ['same-label overlay without an identifier', wrapper, [overlay], false],
  ['named cover inside the wrapper', wrapper, [overlay, hit], false],
  ['foreign cover inside the wrapper', wrapper, [{ ...child, identifier: 'cover' }, hit], false],
  ['anonymous hit without a parent', wrapper, [child], false],
  ['wrapper above an intervening element', wrapper, [child, child, hit], false],
  ['shifted wrapper', { ...wrapper, x: 266 }, [hit], false],
  ['shifted hit', wrapper, [{ ...hit, rect: { ...button, x: 270 } }], false],
  ['shifted child', wrapper, [{ rect: { ...button, x: 270 } }, hit], false],
  ['shifted live parent', wrapper, [child, { ...hit, rect: { ...button, x: 270 } }], false],
] as const) {
  describe(`anonymous menu child: ${scenario}`, () => {
    let daemon: ProviderScenarioHarness;
    let transcript: ProviderScenarioTranscript;
    aroundEach(async (runTest) => {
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
              receiverChain,
            },
          },
          ...(admitted ? [runnerTapEntry({})] : []),
        ],
        async (session, script) => {
          daemon = session;
          transcript = script;
          await runTest();
        },
      );
    }, PROVIDER_SCENARIO_SETUP_TIMEOUT_MS);

    test('dispatches only to an admitted receiver', async () => {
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
    });
  });
}
