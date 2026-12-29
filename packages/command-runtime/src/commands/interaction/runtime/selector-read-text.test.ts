import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { AppError } from '@agent-device/kernel/errors';
import { selector } from './selector-read-utils.ts';
import { createSelectorDevice } from './__tests__/test-utils/index.ts';

const ROOT: RawSnapshotNode = {
  index: 0,
  depth: 0,
  type: 'Application',
  rect: { x: 0, y: 0, width: 400, height: 800 },
};

function row(index: number, label: string, extra: Partial<RawSnapshotNode> = {}): RawSnapshotNode {
  return {
    index,
    depth: 1,
    parentIndex: 0,
    type: 'StaticText',
    identifier: 'title',
    label,
    // Each later row is smaller, so a geometric tiebreak would have a winner.
    rect: { x: 0, y: index * 50, width: 200 - index * 10, height: 40 },
    ...extra,
  };
}

const TITLES = ['Network', 'Devices', 'Apps', 'Alerts', 'Battery', 'Storage', 'Sound'];

const SCREENS: { name: string; rows: RawSnapshotNode[]; text?: string; matches?: number }[] = [
  { name: 'one match', rows: [row(1, 'About')], text: 'About' },
  {
    name: 'a button and its own label',
    rows: [
      row(1, 'About', { type: 'Button', hittable: true }),
      row(2, 'About', { depth: 2, parentIndex: 1, rect: { x: 18, y: 60, width: 80, height: 20 } }),
    ],
    text: 'About',
  },
  { name: 'one text on two elements', rows: [row(1, 'About'), row(2, 'About')], text: 'About' },
  { name: 'seven texts', rows: TITLES.map((title, at) => row(at + 1, title)), matches: 7 },
  {
    name: 'two fields with different values',
    rows: ['Ann', 'Ben'].map((value, at) => row(at + 1, 'Name', { type: 'TextField', value })),
    matches: 2,
  },
  {
    name: 'a clipped match',
    rows: [row(1, 'About'), row(2, 'About', { textClipped: true })],
    matches: 2,
  },
  {
    name: 'no text at all',
    rows: [1, 2].map((at) => row(at, '', { identifier: 'a:id/title' })),
    matches: 2,
  },
];

/** What a point read returns: the text at the centre of the first match, which can be another element's. */
const LIVE_TEXT = 'Version 1.0';

function reads(rows: RawSnapshotNode[], query: string, expectedText = 'anything') {
  const { selectors } = createSelectorDevice(makeSnapshotState([ROOT, ...rows]), {
    readText: LIVE_TEXT,
  });
  const session = 'default';
  return {
    get: () => selectors.get({ session, property: 'text', target: selector(query) }),
    is: () => selectors.is({ session, predicate: 'text', selector: query, expectedText }),
    find: () => selectors.find({ session, query, action: 'get_text' }),
  };
}

type Command = keyof ReturnType<typeof reads>;
const COMMANDS: Command[] = ['get', 'is', 'find'];

for (const { name, rows, text, matches } of SCREENS) {
  for (const command of COMMANDS) {
    test(`${command} text: ${name} ${text ? 'answers from the first match' : 'refuses'}`, async () => {
      const read = reads(rows, `id="${rows[0]!.identifier!}"`, text)[command];
      if (text) {
        const result = await read();
        // Only a single match is read live.
        const printed = rows.length === 1 && command !== 'is' ? LIVE_TEXT : text;
        assert.equal('text' in result ? result.text : undefined, printed);
        assert.equal('node' in result ? result.node?.ref : undefined, 'e2');
        return;
      }
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'AMBIGUOUS_MATCH');
        assert.equal(error.details?.matches, matches);
        return true;
      });
    });
  }
}

const TOTALS = [row(1, 'Total', { type: 'Button' }), row(2, 'Total')];
const CHAINS: { name: string; rows: RawSnapshotNode[]; query: string; commands: Command[] }[] = [
  {
    name: 'the first alternative answers when its matches show one text',
    rows: [...TOTALS, row(3, 'Fallback', { identifier: 'fallback' })],
    query: 'label="Total" || id="fallback"',
    commands: COMMANDS,
  },
  {
    name: 'a later alternative answers when the first shows different texts',
    rows: [
      row(1, 'Ann', { identifier: 'name' }),
      row(2, 'Ben', { identifier: 'name' }),
      row(3, 'Total'),
      row(4, 'Total'),
    ],
    query: 'id="name" || label="Total"',
    // `find` reads the first alternative that matches anything.
    commands: ['get', 'is'],
  },
];

for (const { name, rows, query, commands } of CHAINS) {
  for (const command of commands) {
    test(`${command} text: ${name}`, async () => {
      const result = await reads(rows, query, 'Total')[command]();
      assert.equal('text' in result ? result.text : undefined, 'Total');
    });
  }
}

test('get text refuses a wrapper and its control when their texts differ', async () => {
  const frame = { x: 0, y: 0, width: 100, height: 40 };
  const rows = [
    row(1, 'Account', { type: 'Other', rect: frame }),
    row(2, 'Delete', { type: 'Button', depth: 2, parentIndex: 1, rect: frame }),
  ];
  await assert.rejects(reads(rows, 'id="title"').get, { code: 'AMBIGUOUS_MATCH' });
});

test('find get text by plain text prints the shared text without a live read', async () => {
  const { selectors } = createSelectorDevice(makeSnapshotState([ROOT, ...TOTALS]), {
    readText: LIVE_TEXT,
  });
  const read = { session: 'default', locator: 'text', query: 'Total', action: 'get_text' } as const;
  const shared = await selectors.find(read);
  assert.equal(shared.kind === 'text' ? shared.text : undefined, 'Total');
  const picked = await selectors.find({ ...read, findLast: true });
  assert.equal(picked.kind === 'text' ? picked.text : undefined, LIVE_TEXT);
});
