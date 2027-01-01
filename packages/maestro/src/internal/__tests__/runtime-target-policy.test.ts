import { expect, test } from 'vitest';
import { compileMaestroSelector, matchesMaestroTypedSelector } from '../runtime-target-policy.ts';
import type { MaestroFlatSelector } from '../runtime-target-policy.ts';
import type { MaestroSelector } from '../program-ir.ts';
import { makeSnapshot } from './runtime-target-fixtures.ts';

const matches = (
  node: Parameters<typeof matchesMaestroTypedSelector>[0],
  selector: MaestroFlatSelector,
) => matchesMaestroTypedSelector(node, compileMaestroSelector(selector));

test('typed Maestro text selectors match visible text and state without expression strings', () => {
  const node = makeSnapshot([
    {
      index: 1,
      type: 'TextView',
      value: 'Subtotal: $42.10',
      enabled: true,
      selected: true,
    },
  ]).nodes[0]!;

  expect(matches(node, { text: '^Subtotal.*', enabled: true, selected: true })).toBe(true);
  expect(matches(node, { text: 'Subtotal', selected: false })).toBe(false);
});

test('typed Maestro id and text selectors keep their primary field semantics', () => {
  const node = makeSnapshot([
    {
      index: 1,
      identifier: 'checkout-submit',
      label: 'Submit order',
      value: 'Submit order',
    },
  ]).nodes[0]!;

  expect(matches(node, { id: 'checkout-submit' })).toBe(true);
  expect(matches(node, { text: 'Submit' })).toBe(false);
  expect(matches(node, { text: '^Submit.*' })).toBe(true);
});

test('typed Maestro id selectors do not match nodes without an identifier', () => {
  const [missingId, emptyId, blankId, withId] = makeSnapshot([
    { index: 1, label: 'Submit' },
    { index: 2, identifier: '', label: 'Submit' },
    { index: 3, identifier: '   ', label: 'Submit' },
    { index: 4, identifier: 'checkout-submit', label: 'Submit' },
  ]).nodes;

  for (const node of [missingId!, emptyId!, blankId!]) {
    expect(matches(node, { id: '.*' })).toBe(false);
    expect(matches(node, { id: '(checkout)?' })).toBe(false);
    expect(matches(node, { id: '^$' })).toBe(false);
    expect(matches(node, { text: 'Submit' })).toBe(true);
  }

  expect(matches(withId!, { id: '.*' })).toBe(true);
  expect(matches(withId!, { id: 'checkout-submit' })).toBe(true);
});

test('intersects every field in a compound Maestro selector', () => {
  const node = makeSnapshot([
    {
      index: 1,
      identifier: 'checkout-submit',
      label: 'Submit order',
      value: 'Submit order',
      enabled: true,
    },
  ]).nodes[0]!;

  expect(
    matches(node, {
      id: 'checkout-submit',
      text: 'Submit order',
      enabled: true,
    }),
  ).toBe(true);
  expect(matches(node, { id: 'checkout-submit', text: 'Cancel order' })).toBe(false);
});

test('treats selector values as full Maestro regex without punctuation inference', () => {
  const node = makeSnapshot([
    {
      index: 1,
      type: 'TextView',
      label: 'Item 22 [ready',
    },
  ]).nodes[0]!;

  expect(matches(node, { text: 'item \\d{2} \\[ready' })).toBe(true);
  expect(matches(node, { text: 'Item 2' })).toBe(false);
  expect(matches(node, { text: 'Item 22 [ready' })).toBe(true);
});

test('the node-only matcher rejects full selectors at the type boundary', () => {
  const node = makeSnapshot([{ index: 1, label: 'Save' }]).nodes[0]!;
  const recursiveSelector: MaestroSelector = { text: 'Save', childOf: { id: 'card' } };

  void (() => {
    // @ts-expect-error Recursive selectors require snapshot-aware resolution.
    compileMaestroSelector(recursiveSelector);
  });
  expect(node.label).toBe('Save');
});
