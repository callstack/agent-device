import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import { FIRST_SCREEN_NODES } from '../provider-scenarios/fixtures.ts';
import { runnerSnapshotEntry, runnerTapEntry, withIosContractDaemon } from './daemon-harness.ts';

// Receiver readings recorded from a React Native screen on an iPhone 17 simulator (iOS 26.2).
const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const plain = { isElement: false };
const screen = { rect: at(0, 0, 402, 874), ...plain };

const accept = { label: 'Accept', rect: at(67, 236, 18, 18) };
const glyph = { rect: at(64.3, 233.3, 23.3, 23.3), ...plain };
const plainCover = { rect: at(16, 215, 120, 60), ...plain };

const paragraph = {
  label: 'By continuing you agree to the Terms of Use.',
  rect: at(16, 285, 370, 36),
};
const paragraphHit = { ...paragraph, isElement: true, type: 'StaticText' };
const link = { type: 'Link', label: 'Terms of Use', rect: at(228.9, 285, 90.8, 17.9) };

const pasteText = { label: 'Paste', rect: at(36, 148, 38, 18) };
const pasteCell = { label: 'Paste', rect: at(20, 135, 70, 44) };
const pasteChain = [
  { ...pasteText, isElement: true },
  { rect: pasteText.rect },
  { rect: pasteCell.rect },
];

const tile = { label: 'Tile', rect: at(74, 564, 80, 50) };

const wrapper = { rect: at(71, 561, 86, 56), ...plain };
const deleteButton = { label: 'Delete', rect: at(102, 577, 24, 24), isElement: true };
// A control that replaced the container's text after the snapshot, by what the hit reports first.
const replacements = [
  ['an empty button', [{ ...deleteButton, type: 'Button' }]],
  [
    'a button with text',
    [
      { label: 'X', rect: at(110, 582, 8, 14), type: 'StaticText', ...plain },
      { ...deleteButton, type: 'Button' },
    ],
  ],
  [
    'a button with a plain view',
    [
      { rect: at(108, 583, 12, 12), type: 'Other', ...plain },
      { ...deleteButton, type: 'Button' },
    ],
  ],
  ['a control without a role', [{ ...deleteButton, type: 'Other' }]],
  ['a control that reports no type', [deleteButton]],
] as const;

for (const { scenario, parent, target, chain, pastCover, admitted } of [
  {
    scenario: 'a label-only target under its own oversized hidden child',
    target: { type: 'Other', ...accept },
    chain: [glyph],
    pastCover: [{ rect: accept.rect, ...plain }, { ...accept, isElement: true }, screen],
    admitted: true,
  },
  {
    scenario: 'a label-only target under an overlay in a parent with its label and frame',
    target: { type: 'Other', ...accept },
    chain: [plainCover],
    pastCover: [{ ...accept, ...plain }, screen],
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
    chain: [paragraphHit],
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
    scenario: 'a button drawn by its paragraph',
    parent: { type: 'StaticText', ...paragraph },
    target: { ...link, type: 'Button' },
    chain: [paragraphHit],
    admitted: true,
  },
  {
    scenario: 'other text drawn by its paragraph',
    parent: { type: 'StaticText', ...paragraph },
    target: { ...link, type: 'Other' },
    chain: [paragraphHit],
    admitted: false,
  },
  {
    scenario: 'a link under a button with the label and frame of the paragraph',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ ...paragraphHit, type: 'Button' }],
    admitted: false,
  },
  {
    scenario: 'a link whose hit reports no type',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ ...paragraph, isElement: true }],
    admitted: false,
  },
  {
    scenario: 'a link whose hit does not report whether it is an element',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ ...paragraph, type: 'StaticText' }],
    admitted: false,
  },
  {
    scenario: 'a link in a paragraph with its own identifier',
    parent: { type: 'StaticText', identifier: 'legal', ...paragraph },
    target: link,
    chain: [{ ...paragraphHit, identifier: 'legal' }],
    admitted: true,
  },
  {
    scenario: 'a link in a paragraph whose identifier only its container reports',
    parent: { type: 'StaticText', identifier: 'legal', ...paragraph },
    target: link,
    chain: [paragraphHit],
    admitted: true,
  },
  {
    scenario: 'a link under identified text with the label of an unidentified paragraph',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ ...paragraphHit, identifier: 'toast' }],
    admitted: false,
  },
  {
    scenario: 'a link under text with another identifier',
    parent: { type: 'StaticText', identifier: 'legal', ...paragraph },
    target: link,
    chain: [{ ...paragraphHit, identifier: 'toast' }],
    admitted: false,
  },
  {
    scenario: 'a link in a partly scrolled paragraph',
    parent: { type: 'StaticText', ...paragraph, rect: at(16, 285, 370, 24) },
    target: link,
    chain: [paragraphHit],
    admitted: true,
  },
  {
    scenario: 'a link under same-label text that does not hold the paragraph',
    parent: { type: 'StaticText', ...paragraph },
    target: link,
    chain: [{ ...paragraphHit, rect: link.rect }],
    admitted: false,
  },
  {
    scenario: 'a label-only target past an element that does not report whether it is one',
    target: { type: 'Other', ...accept },
    chain: [{ rect: glyph.rect }],
    pastCover: [{ ...accept, isElement: true }],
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
    scenario: 'an identified container past the oversized wrapper of its accessible text',
    target: { type: 'Other', identifier: 'card', rect: tile.rect },
    chain: [
      { label: 'Go', rect: at(104, 579, 20, 20), isElement: true, type: 'StaticText' },
      wrapper,
    ],
    pastCover: [{ identifier: 'card', rect: tile.rect, ...plain }, screen],
    admitted: true,
  },
  ...replacements.map(([control, controlChain]) => ({
    scenario: `an identified container past ${control} in its oversized wrapper`,
    parent: undefined,
    target: { type: 'Other', identifier: 'card', rect: tile.rect },
    chain: [...controlChain, wrapper],
    pastCover: [{ identifier: 'card', rect: tile.rect, ...plain }, screen],
    admitted: false,
  })),
  {
    scenario: 'an identified container past the hidden halo of a button inside it',
    target: { type: 'Other', identifier: 'card', rect: tile.rect },
    chain: [{ rect: at(64, 539, 100, 100), type: 'Other', ...plain }],
    pastCover: [
      { ...deleteButton, type: 'Button' },
      { identifier: 'card', rect: tile.rect, ...plain },
    ],
    admitted: false,
  },
  {
    scenario:
      'an identified container past a run entry that does not report whether it is an element',
    target: { type: 'Other', identifier: 'card', rect: tile.rect },
    chain: [wrapper],
    pastCover: [{ rect: wrapper.rect }, { identifier: 'card', rect: tile.rect, ...plain }],
    admitted: false,
  },
  {
    scenario: 'an identified container past a button behind its accessible text',
    target: { type: 'Other', identifier: 'card', rect: tile.rect },
    chain: [
      { label: 'X', rect: at(110, 582, 8, 14), isElement: true, type: 'StaticText' },
      { ...deleteButton, type: 'Button' },
      wrapper,
    ],
    pastCover: [{ identifier: 'card', rect: tile.rect, ...plain }],
    admitted: false,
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
