import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ProviderScenarioHarness } from '../provider-scenarios/harness.ts';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

const screen = FIRST_SCREEN_NODES[0]!.rect;
const row = { x: 16, y: 555, width: 370, height: 52 };
const general = { identifier: 'com.apple.settings.general', label: 'General', rect: row };
const cover = { identifier: 'loading-cover', label: 'Loading', rect: row };
const inner = { x: 180, y: 560, width: 40, height: 40 };

const cell = { index: 3, depth: 2, parentIndex: 1, type: 'Cell', label: 'General', rect: row };
const above = [
  { ...FIRST_SCREEN_NODES[0]!, depth: 0 },
  { index: 1, depth: 1, parentIndex: 0, type: 'CollectionView', label: 'List', rect: screen },
  { ...cell, index: 2, label: 'Accessibility', rect: { ...row, y: 503 } },
];
const kept = [...above, cell];
const button = { index: 4, depth: 3, parentIndex: 3, type: 'Button', hittable: true, ...general };

function depthLimited(cut: readonly unknown[], shown: readonly unknown[] = kept) {
  return runnerSnapshotEntry(shown, {
    qualityPayload: { nodes: [...shown, ...cut], truncated: false },
  });
}

/** Captures with `observe`, then presses the row by its ref and checks what the runner was sent. */
async function pressRow(params: {
  captures: readonly ReturnType<typeof runnerSnapshotEntry>[];
  observe: (daemon: ProviderScenarioHarness) => Promise<void>;
  hit: { identifier?: string; label?: string; rect: typeof row };
  admitted: boolean;
}) {
  const { captures, observe, hit, admitted } = params;
  const receiverChain = [hit, { rect: row }, { identifier: 'list', rect: screen }];
  await withIosContractDaemon(
    [
      ...captures,
      {
        command: 'ios.runner.touchReceiver',
        result: { receiverRead: 'measured', receiverChain },
      },
      ...(admitted ? [runnerTapEntry({})] : []),
    ],
    async (daemon, transcript) => {
      await observe(daemon);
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
          ...captures.map(({ command }) => command),
          'ios.runner.touchReceiver',
          ...(admitted ? ['ios.runner.tap'] : []),
        ],
      );
    },
  );
}

const snapshotAtDepth = async (daemon: ProviderScenarioHarness) => {
  assertRpcOk(await daemon.callCommand('snapshot', [], { snapshotDepth: 2 }));
};
const diffAtDepth = async (daemon: ProviderScenarioHarness) => {
  assertRpcOk(await daemon.callCommand('diff', ['snapshot'], { snapshotDepth: 2 }));
};

for (const [scenario, cut, hit, admitted] of [
  ['the button cut from the row', [button], general, true],
  [
    'a cut button with another label than the row',
    [{ ...button, label: 'General, new' }],
    { ...general, label: 'General, new' },
    true,
  ],
  ['a button the complete tree lacks', [], general, false],
  ['a button cut from the neighboring row', [{ ...button, parentIndex: 2 }], general, false],
  ['a blocker that appeared over the row', [button], { ...general, identifier: 'blocker' }, false],
  [
    'a smaller control cut from the row',
    [{ ...button, rect: inner }],
    { ...general, rect: inner },
    false,
  ],
  [
    'the button of one of two rows that look the same',
    [button, { ...cell, index: 5 }],
    general,
    false,
  ],
  [
    'a disabled cover in the row at capture',
    [button, { ...button, ...cover, index: 5, enabled: false, hittable: false }],
    cover,
    false,
  ],
  [
    'a hittable cover in the row at capture',
    [button, { ...button, ...cover, index: 5 }],
    cover,
    false,
  ],
  [
    'a control without an identifier',
    [{ ...button, identifier: undefined, label: 'Continue' }],
    { label: 'Continue', rect: row },
    false,
  ],
] as const) {
  test(`depth-limited row: ${scenario}`, async () => {
    await pressRow({ captures: [depthLimited(cut)], observe: snapshotAtDepth, hit, admitted });
  });
}

for (const child of ['elem-full-deco-child', 'elem-full-pressable-child']) {
  test(`depth-limited container with its own identifier: ${child} is a cover`, async () => {
    const hit = { identifier: child, rect: row };
    const container = { ...cell, identifier: child.replace('child', 'container') };
    const cut = { ...hit, index: 4, depth: 3, parentIndex: 3, type: 'Other', hittable: true };
    await pressRow({
      captures: [depthLimited([cut], [...above, container])],
      observe: snapshotAtDepth,
      hit,
      admitted: false,
    });
  });
}

test('a later depth-limited diff does not vouch for a control the issuing snapshot lacked', async () => {
  await pressRow({
    captures: [runnerSnapshotEntry(kept), depthLimited([button])],
    observe: async (daemon) => {
      assertRpcOk(await daemon.callCommand('snapshot'));
      await diffAtDepth(daemon);
    },
    hit: general,
    admitted: false,
  });
});

test('a row that a later diff saw elsewhere keeps the control its own snapshot cut', async () => {
  const moved = { ...row, y: row.y + 20 };
  await pressRow({
    captures: [depthLimited([button]), depthLimited([], [...above, { ...cell, rect: moved }])],
    observe: async (daemon) => {
      await snapshotAtDepth(daemon);
      await diffAtDepth(daemon);
    },
    hit: { ...general, rect: moved },
    admitted: true,
  });
});
