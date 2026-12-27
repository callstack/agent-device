import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

// Receiver readings recorded from a React Native screen on an iPhone 17 simulator (iOS 26.2).
const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const screen = { rect: at(0, 0, 402, 874) };

const accept = { label: 'Accept', rect: at(67, 236, 18, 18) };
const glyph = { rect: at(64.3, 233.3, 23.3, 23.3) };
const plainCover = { rect: at(16, 215, 120, 60) };

const paragraph = {
  label: 'By continuing you agree to the Terms of Use.',
  rect: at(16, 285, 370, 36),
};
const link = { type: 'Link', label: 'Terms of Use', rect: at(228.9, 285, 90.8, 17.9) };

const pasteText = { label: 'Paste', rect: at(36, 148, 38, 18) };
const pasteCell = { label: 'Paste', rect: at(20, 135, 70, 44) };
const pasteChain = [
  { ...pasteText, isElement: true },
  { rect: pasteText.rect },
  { rect: pasteCell.rect },
];

const tile = { label: 'Tile', rect: at(74, 564, 80, 50) };

for (const { scenario, parent, target, chain, pastCover, admitted } of [
  {
    scenario: 'a label-only target under its own oversized hidden child',
    target: { type: 'Other', ...accept },
    chain: [glyph],
    pastCover: [{ rect: accept.rect }, { ...accept, isElement: true }, screen],
    admitted: true,
  },
  {
    scenario: 'a label-only target under an overlay in a parent with its label and frame',
    target: { type: 'Other', ...accept },
    chain: [plainCover],
    pastCover: [accept, screen],
    admitted: false,
  },
  {
    scenario: 'a label-only target under an overlay in an accessible parent elsewhere',
    target: { type: 'Other', ...accept },
    chain: [plainCover],
    pastCover: [{ label: 'Accept', rect: screen.rect, isElement: true }],
    admitted: false,
  },
  {
    scenario: 'a label-only target under a foreign accessible control',
    target: { type: 'Other', ...accept },
    chain: [glyph],
    pastCover: [
      { label: 'Close', rect: accept.rect, isElement: true },
      { ...accept, isElement: true },
    ],
    admitted: false,
  },
  {
    scenario: 'a link drawn by its paragraph',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ ...paragraph, isElement: true }],
    admitted: true,
  },
  {
    scenario: 'a link under a plain overlay',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ rect: paragraph.rect }],
    pastCover: [screen],
    admitted: false,
  },
  {
    scenario: 'a link under other text',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ label: 'Copied', rect: paragraph.rect, isElement: true }],
    admitted: false,
  },
  {
    scenario: 'a button inside a labelled text',
    parent: { type: 'StaticText', ...paragraph },
    target: { ...link, type: 'Button' },
    chain: [{ ...paragraph, isElement: true }],
    admitted: false,
  },
  {
    scenario: 'the Paste cell over its own text',
    target: { type: 'Cell', ...pasteCell },
    chain: [...pasteChain, pasteCell],
    admitted: true,
  },
  {
    scenario: 'the Paste text in its same-label cell',
    parent: { type: 'Cell', ...pasteCell },
    target: { type: 'StaticText', ...pasteText },
    chain: pasteChain,
    pastCover: [pasteCell],
    admitted: true,
  },
  {
    scenario: 'a cell under its unnamed same-frame child',
    target: { type: 'Other', ...tile },
    chain: [{ rect: tile.rect }, { ...tile, isElement: true }, screen],
    admitted: true,
  },
  {
    scenario: 'a cell under an unnamed same-frame sibling',
    target: { type: 'Other', ...tile },
    chain: [{ rect: tile.rect }, screen],
    admitted: false,
  },
  {
    scenario: 'a control under its own shifted hidden child',
    target: { type: 'Other', ...tile },
    chain: [{ rect: { ...tile.rect, y: 580 } }, { ...tile, isElement: true }, screen],
    admitted: true,
  },
]) {
  test(`touch owner: ${scenario}`, async () => {
    const nodes = [
      FIRST_SCREEN_NODES[0],
      ...(parent ? [{ index: 1, parentIndex: 0, hittable: true, ...parent }] : []),
      { index: parent ? 2 : 1, parentIndex: parent ? 1 : 0, hittable: true, ...target },
    ];
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(nodes),
        {
          command: 'ios.runner.touchReceiver',
          result: {
            receiverRead: 'measured',
            receiverChain: chain,
            ...(pastCover ? { receiverPastCover: pastCover } : {}),
          },
        },
        ...(admitted ? [runnerTapEntry({})] : []),
      ],
      async (daemon) => {
        assertRpcOk(await daemon.callCommand('snapshot'));
        const result = await daemon.callCommand('press', [parent ? '@e3' : '@e2']);
        if (admitted) {
          assertRpcOk(result);
          return;
        }
        const details = result.json?.error?.data?.details;
        assert.equal(details?.reason, 'target_covered', JSON.stringify(result.json));
        assert.equal(details?.dispatched, 'no');
      },
    );
  });
}
