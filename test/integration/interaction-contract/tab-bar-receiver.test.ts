import assert from 'node:assert/strict';
import { aroundEach, describe, test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import {
  PROVIDER_SCENARIO_SETUP_TIMEOUT_MS,
  type ProviderScenarioHarness,
} from '../provider-scenarios/harness.ts';
import type { ProviderScenarioTranscript } from '../provider-scenarios/transcript.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const SCREEN_RECT = { x: 0, y: 0, width: 402, height: 874 };
const TAB_BAR_RECT = { x: 0, y: 791, width: 402, height: 83 };

const HOME_TAB_RECT = { x: 25, y: 795, width: 98.66666666666667, height: 54 };
const CALENDAR_TAB_RECT = { x: 116.66666666666666, y: 795, width: 98.66666666666666, height: 54 };
const CAPTURES_TAB_RECT = { x: 208.33333333333334, y: 795, width: 98.66666666666666, height: 54 };
const ACTION_TAB_RECT = { x: 319, y: 791, width: 62, height: 62 };

// Reproduces #5738: on iOS 27 with a detached prominent UITabBar item ("Action"), XCTest's
// `requestElementAtPoint` at a sibling tab's center returns the non-overlapping prominent item
// (followed by anonymous internal wrappers before UITabBar), causing ref-based `press` on that
// sibling tab to refuse as "covered by Action" unless admitted via the non-overlapping sibling rule.
const NODES = [
  { index: 0, depth: 0, type: 'Application', label: 'Example', rect: SCREEN_RECT },
  {
    index: 1,
    parentIndex: 0,
    depth: 1,
    type: 'TabBar',
    role: 'UITabBar',
    label: 'Tab Bar',
    rect: TAB_BAR_RECT,
    enabled: true,
    hittable: true,
  },
  {
    index: 2,
    parentIndex: 1,
    depth: 2,
    type: 'Button',
    role: '_UITabButton',
    label: 'Home',
    rect: HOME_TAB_RECT,
    enabled: true,
    selected: true,
    hittable: true,
  },
  {
    index: 3,
    parentIndex: 1,
    depth: 2,
    type: 'Button',
    role: '_UITabButton',
    label: 'Calendar',
    rect: CALENDAR_TAB_RECT,
    enabled: true,
    hittable: true,
  },
  {
    index: 4,
    parentIndex: 1,
    depth: 2,
    type: 'Button',
    role: '_UITabButton',
    label: 'Captures',
    rect: CAPTURES_TAB_RECT,
    enabled: true,
    hittable: true,
  },
  {
    index: 5,
    parentIndex: 1,
    depth: 2,
    type: 'Button',
    role: '_UITabButton',
    label: 'Action',
    rect: ACTION_TAB_RECT,
    enabled: true,
    hittable: true,
  },
];

for (const [scenario, receiverChain, admitted] of [
  [
    'live iOS 27.2 prominent sibling chain with wrapper intermediates',
    [
      { label: 'Action', rect: ACTION_TAB_RECT },
      { rect: ACTION_TAB_RECT },
      { rect: ACTION_TAB_RECT },
      { rect: ACTION_TAB_RECT },
      { label: 'Tab Bar', rect: TAB_BAR_RECT },
    ],
    true,
  ],
  ['prominent sibling directly at chain[0]', [{ label: 'Action', rect: ACTION_TAB_RECT }], true],
  [
    'prominent sibling with whitespace normalization and 1pt drift',
    [{ label: ' Action ', rect: { ...ACTION_TAB_RECT, x: ACTION_TAB_RECT.x + 1 } }],
    true,
  ],
  [
    'real overlay covering tap point',
    [
      { label: 'Saving', rect: { x: 100, y: 780, width: 200, height: 60 } },
      { label: 'Tab Bar', rect: TAB_BAR_RECT },
    ],
    false,
  ],
  [
    'modal backdrop covering screen and tab bar',
    [{ label: 'Overlay Backdrop', rect: SCREEN_RECT }],
    false,
  ],
  [
    'cover carrying sibling label over target rect',
    [{ label: 'Action', rect: CALENDAR_TAB_RECT }],
    false,
  ],
  ['unnamed cover at sibling rect', [{ rect: ACTION_TAB_RECT }], false],
  [
    'foreign identifier on sibling rect',
    [{ identifier: 'badge.cover', label: 'Action', rect: ACTION_TAB_RECT }],
    false,
  ],
] as const) {
  describe(`UITabBar receiver admission: ${scenario}`, () => {
    let daemon: ProviderScenarioHarness;
    let transcript: ProviderScenarioTranscript;
    aroundEach(async (runTest) => {
      await withIosContractDaemon(
        [
          runnerSnapshotEntry(NODES),
          {
            command: 'ios.runner.touchReceiver',
            result: {
              receiverRead: 'measured',
              receiverChain,
            },
          },
          ...(admitted ? [runnerTapEntry({ x: 166, y: 822 })] : []),
        ],
        async (session, script) => {
          daemon = session;
          transcript = script;
          await runTest();
        },
      );
    }, PROVIDER_SCENARIO_SETUP_TIMEOUT_MS);

    test('dispatches only to an admitted receiver', async () => {
      const snapshot = assertRpcOk<{ nodes: Array<{ ref?: string; label?: string }> }>(
        await daemon.callCommand('snapshot', [], { snapshotInteractiveOnly: true }),
      );
      const calendar = snapshot.nodes.find((candidate) => candidate.label === 'Calendar');
      assert.ok(calendar?.ref, 'expected Calendar tab ref in snapshot');

      const result = await daemon.callCommand('press', [`@${calendar.ref}`]);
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
