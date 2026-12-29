import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseReplayScriptDetailed } from '../script.ts';
import { formatPortableActionLine } from '../script-formatting.ts';

test('is keeps capture flags separate from its predicate and selector', () => {
  const [visible, absent] = parseReplayScriptDetailed(
    'is visible id="checkout" --raw --depth 2 --scope "Cart total"\nis absent id="spinner" --scope Cart\n',
  ).actions;
  assert.deepEqual(visible?.positionals, ['visible', 'id="checkout"']);
  assert.deepEqual(visible?.flags, {
    snapshotRaw: true,
    snapshotDepth: 2,
    snapshotScope: 'Cart total',
  });
  assert.deepEqual(absent?.positionals, ['absent', 'id="spinner"']);
  assert.deepEqual(absent?.flags, { snapshotScope: 'Cart' });
});

test('is text keeps quoted flag names literal while parsing bare capture flags', () => {
  const [action] = parseReplayScriptDetailed(
    `is text id="example" "--raw" '--scope' "--depth" 2 --raw\n`,
  ).actions;
  assert.deepEqual(action?.positionals, [
    'text',
    'id="example"',
    '--raw',
    '--scope',
    '--depth',
    '2',
  ]);
  assert.deepEqual(action?.flags, { snapshotRaw: true });
});

test('recorded is text preserves the expected text and the capture options on replay', () => {
  const positionals = ['text', 'id="checkout"', '--raw'];
  const flags = { snapshotRaw: true, snapshotDepth: 0, snapshotScope: 'Cart total' };
  const line = formatPortableActionLine({ ts: 0, command: 'is', positionals, flags });
  const [action] = parseReplayScriptDetailed(line).actions;
  assert.deepEqual(action?.positionals, positionals);
  assert.deepEqual(action?.flags, flags);
});
