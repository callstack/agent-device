import { expect, test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { validateIosPayload } from './invariants.ts';
import {
  buttonRowNodes,
  elementClassicRoomListNodes,
  legitimatelyLabeledCellNodes,
} from './rows.fixtures.ts';
import { buildIosInteractiveSnapshotPresentation } from './semantic-index.ts';

const smallFrame = { x: 332, y: 585, width: 30, height: 30 };

function presentedRow(row: Partial<RawSnapshotNode>, button: Partial<RawSnapshotNode>) {
  const nodes = buildIosInteractiveSnapshotPresentation(buttonRowNodes(row, button)).nodes;
  expect(nodes.map((node) => node.type)).toEqual(['Application', 'Cell']);
  const { enabled, hittable, selected, value } = nodes[1]!;
  return { enabled, hittable, selected, value };
}

test('iOS row presentation associates generic room cells with their descendant titles', () => {
  const nodes = buildIosInteractiveSnapshotPresentation(elementClassicRoomListNodes).nodes;

  expect(nodes.filter((node) => node.type === 'Cell').map((node) => node.label)).toEqual([
    'Book Club',
    'Team Standup',
  ]);
  expect(nodes.filter((node) => node.label === 'Book Club')).toHaveLength(1);
  expect(nodes.filter((node) => node.label === 'Team Standup')).toHaveLength(1);
});

test('iOS row presentation preserves a legitimate no-space cell label', () => {
  const nodes = buildIosInteractiveSnapshotPresentation(legitimatelyLabeledCellNodes).nodes;

  expect(nodes.find((node) => node.type === 'Cell')?.label).toBe('StemCell');
});

test.each([
  ['a row named by its text', {}],
  ['a row that carries the name itself', { label: 'Plan' }],
])('iOS row presentation gives %s the state of the button it replaces', (_name, row) => {
  const plain = { enabled: true, hittable: true, selected: undefined, value: undefined };

  expect(presentedRow(row, {})).toEqual(plain);
  expect(presentedRow(row, { enabled: false })).toEqual({
    ...plain,
    enabled: false,
    hittable: false,
  });
  expect(presentedRow(row, { selected: true })).toEqual({ ...plain, selected: true });
  expect(presentedRow(row, { value: 'Apple' })).toEqual({ ...plain, value: 'Apple' });
});

test('a row disabled by its button passes the presented payload check', () => {
  const source = buttonRowNodes({}, { enabled: false });
  const { nodes } = buildIosInteractiveSnapshotPresentation(source);

  expect(nodes[1]?.enabled).toBe(false);
  expect(() =>
    validateIosPayload(nodes, 'presented', 'regular', source[0]!.rect, 'cursor-projected'),
  ).not.toThrow();
});

test('iOS row presentation keeps the state that the row reports itself', () => {
  const own = { enabled: false, hittable: false, selected: true, value: 'row value' };

  expect(presentedRow(own, { value: 'button value' })).toEqual(own);
});

test('iOS row presentation takes state from a button with a longer name that fills its row', () => {
  const button = { identifier: 'plan', label: 'Plan, Free', enabled: false };

  expect(presentedRow({ identifier: 'plan' }, button)).toMatchObject({ enabled: false });
});

test.each([
  ['with another name', 'Buy'],
  ['that the row is named after', 'Plan'],
  ['without a name', undefined],
])('iOS row presentation takes no state from a small control %s', (_name, label) => {
  const control = { identifier: 'plan', label, enabled: false, value: '$3', rect: smallFrame };

  expect(presentedRow({ identifier: 'plan' }, control)).toEqual({
    enabled: true,
    hittable: true,
    selected: undefined,
    value: undefined,
  });
});
