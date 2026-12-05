import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { formatRole } from '@agent-device/kernel/snapshot';
import { buildSnapshotDiff } from '../snapshot-diff.ts';
import { formatSnapshotLine } from '../snapshot-lines.ts';

function slider(value?: string, label = 'Brightness', type = 'Other'): SnapshotNode {
  return {
    ref: 'e3',
    index: 0,
    depth: 0,
    type,
    kind: formatRole(type),
    label,
    ...(value === undefined ? {} : { value }),
    enabled: true,
    hittable: true,
  };
}

test.each([[false], [true]])(
  'a labeled non-editable node prints its differing value (summarize=%s)',
  (summarizeTextSurfaces) => {
    const line = formatSnapshotLine(slider('60%'), 0, false, undefined, { summarizeTextSurfaces });
    assert.equal(line, '@e3 [other] "Brightness" [value:"60%"]');
  },
);

test.each([
  ['no value', slider()],
  ['value equal to the label', slider('Brightness')],
  ['unlabeled node, value already shown as the label', slider('60%', '')],
  ['editable node, value already shown as the label', slider('hello', 'Name', 'TextField')],
])('no value marker for %s', (_name, node) => {
  const line = formatSnapshotLine(node, 0, false, undefined, { summarizeTextSurfaces: true });
  assert.doesNotMatch(line, /\[value:/);
});

test('a value-only change diffs as changed lines that read differently', () => {
  const diff = buildSnapshotDiff([slider('60%')], [slider('96%')]);
  const changed = diff.lines.filter((line) => line.kind !== 'unchanged');

  assert.equal(diff.summary.unchanged, 0);
  assert.equal(diff.summary.additions, 1);
  assert.equal(diff.summary.removals, 1);
  assert.match(changed[0]!.text, /\[value:"60%"\]/);
  assert.match(changed.at(-1)!.text, /\[value:"96%"\]/);
});

test('a still value diffs as unchanged', () => {
  const diff = buildSnapshotDiff([slider('60%')], [slider('60%')]);
  assert.equal(
    diff.lines.every((line) => line.kind === 'unchanged'),
    true,
  );
});
