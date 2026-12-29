import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { buildSnapshotDiff } from '../snapshot-diff.ts';
import { formatSnapshotLine } from '../snapshot-lines.ts';

function screen(prefix: string, count: number): SnapshotNode[] {
  return Array.from({ length: count }, (_, index) => ({
    ref: `e${index + 1}`,
    index,
    depth: 0,
    type: 'XCUIElementTypeStaticText',
    label: `${prefix} ${index}`,
  }));
}

test('two disjoint 3,000-line screens produce the full replacement diff', () => {
  const diff = buildSnapshotDiff(screen('Before', 3_000), screen('After', 3_000), {
    flatten: true,
  });
  assert.deepEqual(diff.summary, { additions: 3_000, removals: 3_000, unchanged: 0 });
  assert.equal(diff.lines[0]?.kind, 'removed');
  assert.equal(diff.lines.at(-1)?.kind, 'added');
});

test('a shared leading block is reported unchanged before the changed tail', () => {
  const shared = screen('Shared', 2_000);
  const diff = buildSnapshotDiff(
    [...shared, ...screen('Old', 2)],
    [...shared, ...screen('New', 3)],
    {
      flatten: true,
    },
  );
  assert.deepEqual(diff.summary, { additions: 3, removals: 2, unchanged: 2_000 });
  assert.equal(
    diff.lines.slice(0, 2_000).every((line) => line.kind === 'unchanged'),
    true,
  );
});

test('a replaced suffix keeps duplicate lines in order and refs only on additions', () => {
  const shared = screen('Header', 1);
  const old = screen('Old', 40);
  const next = screen('New', 50);
  next[1]!.label = next[0]!.label;
  const diff = buildSnapshotDiff([...shared, ...old], [...shared, ...next], {
    flatten: true,
    withRefs: true,
  });
  assert.deepEqual(diff.lines, [
    ...shared.map((node) => ({ kind: 'unchanged', text: formatSnapshotLine(node, 0, false) })),
    ...old.map((node) => ({ kind: 'removed', text: formatSnapshotLine(node, 0, false) })),
    ...next.map((node) => ({
      kind: 'added',
      text: formatSnapshotLine(node, 0, false),
      ref: node.ref,
    })),
  ]);
});

test('one late match uses the first of two equal current lines', () => {
  const old = screen('Old', 40);
  const next = screen('New', 50);
  next[48]!.label = old[39]!.label;
  next[49]!.label = old[39]!.label;
  const diff = buildSnapshotDiff(old, next, { flatten: true, withRefs: true });
  assert.deepEqual(diff.summary, { additions: 49, removals: 39, unchanged: 1 });
  assert.equal(diff.lines.at(-2)?.kind, 'unchanged');
  assert.equal(diff.lines.at(-1)?.ref, 'e50');
});
