import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { parseSelectorChain } from './parse.ts';
import { listSelectorChainMatches, resolveSelectorChain } from './resolve.ts';

function node(overrides: Partial<SnapshotNode> & { index: number }): SnapshotNode {
  return {
    ref: `e${overrides.index + 1}`,
    depth: 0,
    ...overrides,
  };
}

function resolve(nodes: SnapshotNode[], expression: string, platform: 'ios' | 'android' = 'ios') {
  const chain = parseSelectorChain(expression);
  assert.ok(chain, `selector failed to parse: ${expression}`);
  return resolveSelectorChain(nodes, chain, { platform });
}

function listMatches(
  nodes: SnapshotNode[],
  expression: string,
  platform: 'ios' | 'android' = 'ios',
) {
  const chain = parseSelectorChain(expression);
  assert.ok(chain, `selector failed to parse: ${expression}`);
  return listSelectorChainMatches(nodes, chain, { platform })?.matchedNodes ?? [];
}

test('label-only selectors do not match unlabelled Cell or Button containers (#6052)', () => {
  const nodes: SnapshotNode[] = [
    node({ index: 0, type: 'XCUIElementTypeApplication', depth: 0 }),
    node({ index: 1, parentIndex: 0, type: 'XCUIElementTypeCell', depth: 1 }),
    node({
      index: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeStaticText',
      label: 'Milk',
      depth: 2,
    }),
    node({ index: 3, parentIndex: 0, type: 'XCUIElementTypeCell', depth: 1 }),
    node({
      index: 4,
      parentIndex: 3,
      type: 'XCUIElementTypeTextField',
      label: 'Email',
      depth: 2,
    }),
  ];

  assert.equal(resolve(nodes, 'label=Milk')?.node.index, 2);
  assert.equal(listMatches(nodes, 'label=Milk').length, 1);
  assert.equal(resolve(nodes, 'label=Email')?.node.index, 4);
  assert.equal(listMatches(nodes, 'label=Email').length, 1);
});

test('role + label matches unlabelled About cell and General card button on iOS only (#6052)', () => {
  const nodes: SnapshotNode[] = [
    node({ index: 0, type: 'XCUIElementTypeApplication', depth: 0 }),
    node({ index: 1, parentIndex: 0, type: 'XCUIElementTypeCell', depth: 1 }),
    node({ index: 2, parentIndex: 1, type: 'XCUIElementTypeButton', label: 'About', depth: 2 }),
    node({ index: 3, parentIndex: 0, type: 'XCUIElementTypeButton', depth: 1 }),
    node({
      index: 4,
      parentIndex: 3,
      type: 'XCUIElementTypeStaticText',
      label: 'General',
      depth: 2,
    }),
  ];

  assert.equal(resolve(nodes, 'role=cell label=About')?.node.index, 1);
  assert.equal(resolve(nodes, 'label=About')?.node.index, 2);
  assert.equal(resolve(nodes, 'role=button label=General')?.node.index, 3);
  assert.equal(resolve(nodes, 'label=General')?.node.index, 4);
  assert.equal(resolve(nodes, 'role=cell label=About', 'android'), null);
});

test('title text wins over icon and button descendants inside a row (#6052)', () => {
  const nodes: SnapshotNode[] = [
    node({ index: 0, type: 'XCUIElementTypeApplication', depth: 0 }),
    node({ index: 1, parentIndex: 0, type: 'XCUIElementTypeCell', depth: 1 }),
    node({
      index: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeImage',
      label: 'unread badge',
      depth: 2,
    }),
    node({ index: 3, parentIndex: 1, type: 'XCUIElementTypeButton', label: 'Delete', depth: 2 }),
    node({
      index: 4,
      parentIndex: 1,
      type: 'XCUIElementTypeStaticText',
      label: 'Alice',
      depth: 2,
    }),
  ];

  assert.equal(resolve(nodes, 'role=cell label=Alice')?.node.index, 1);
  assert.equal(resolve(nodes, 'role=cell label=Delete'), null);
  assert.equal(resolve(nodes, 'role=cell label="unread badge"'), null);
});

test('respects own label, depth cap of 4, and text-entry boundary (#5641, #6052)', () => {
  const nodes: SnapshotNode[] = [
    node({ index: 0, type: 'XCUIElementTypeApplication', depth: 0 }),
    node({ index: 1, parentIndex: 0, type: 'XCUIElementTypeCell', label: 'Settings', depth: 1 }),
    node({
      index: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeStaticText',
      label: 'About',
      depth: 2,
    }),
    node({ index: 3, parentIndex: 0, type: 'XCUIElementTypeButton', depth: 1 }),
    node({ index: 4, parentIndex: 3, type: 'XCUIElementTypeOther', depth: 2 }),
    node({ index: 5, parentIndex: 4, type: 'XCUIElementTypeOther', depth: 3 }),
    node({ index: 6, parentIndex: 5, type: 'XCUIElementTypeOther', depth: 4 }),
    node({
      index: 7,
      parentIndex: 6,
      type: 'XCUIElementTypeStaticText',
      label: 'Depth4',
      depth: 5,
    }),
    node({ index: 8, parentIndex: 0, type: 'XCUIElementTypeButton', depth: 1 }),
    node({ index: 9, parentIndex: 8, type: 'XCUIElementTypeOther', depth: 2 }),
    node({ index: 10, parentIndex: 9, type: 'XCUIElementTypeOther', depth: 3 }),
    node({ index: 11, parentIndex: 10, type: 'XCUIElementTypeOther', depth: 4 }),
    node({ index: 12, parentIndex: 11, type: 'XCUIElementTypeOther', depth: 5 }),
    node({
      index: 13,
      parentIndex: 12,
      type: 'XCUIElementTypeStaticText',
      label: 'Depth5',
      depth: 6,
    }),
    node({ index: 14, parentIndex: 0, type: 'XCUIElementTypeCell', depth: 1 }),
    node({ index: 15, parentIndex: 14, type: 'XCUIElementTypeTextView', depth: 2 }),
    node({
      index: 16,
      parentIndex: 15,
      type: 'XCUIElementTypeStaticText',
      label: 'Vertical scroll bar, 1 page',
      depth: 3,
    }),
  ];

  assert.equal(resolve(nodes, 'role=cell label=About'), null);
  assert.equal(resolve(nodes, 'role=cell label=Settings')?.node.index, 1);
  assert.equal(resolve(nodes, 'role=button label=Depth4')?.node.index, 3);
  assert.equal(resolve(nodes, 'role=button label=Depth5'), null);
  assert.equal(resolve(nodes, 'role=cell label="Vertical scroll bar, 1 page"'), null);
});
