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
    rect: { x: 0, y: index * 50, width: 200, height: 40 },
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

for (const { name, rows, text, matches } of SCREENS) {
  const id = rows[0]!.identifier!;
  const query = `id="${id}"`;
  const device = () => createSelectorDevice(makeSnapshotState([ROOT, ...rows]));
  const reads = {
    'get text': async () =>
      await device().selectors.get({
        session: 'default',
        property: 'text',
        target: selector(query),
      }),
    'is text': async () =>
      await device().selectors.is({
        session: 'default',
        predicate: 'text',
        selector: query,
        expectedText: text ?? 'anything',
      }),
    'find get text': async () =>
      await device().selectors.find({
        session: 'default',
        locator: 'id',
        query: id,
        action: 'get_text',
      }),
  };
  for (const [command, read] of Object.entries(reads)) {
    test(`${command}: ${name} ${text ? 'answers from the first match' : 'refuses'}`, async () => {
      if (text) {
        const result = await read();
        assert.equal('text' in result ? result.text : undefined, text);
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
