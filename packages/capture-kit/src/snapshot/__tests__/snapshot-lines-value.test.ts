import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { resolveSnapshotRole } from '@agent-device/kernel/snapshot';
import { buildSnapshotDiff } from '../snapshot-diff.ts';
import { formatSnapshotLine } from '../snapshot-lines.ts';

function slider(value?: string, label = 'Brightness', type = 'Other'): SnapshotNode {
  return {
    ref: 'e3',
    index: 0,
    depth: 0,
    type,
    kind: resolveSnapshotRole({ type: type }),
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
  [
    'checkable node, value already shown as its state',
    { ...slider('1', 'Wi-Fi', 'Switch'), checked: true },
  ],
])('no value marker for %s', (_name, node) => {
  const line = formatSnapshotLine(node, 0, false, undefined, { summarizeTextSurfaces: true });
  assert.doesNotMatch(line, /\[value:/);
});

test('a long value with quotes and backslashes is escaped and truncated', () => {
  const value = `say "hi" C:\\dir ${'x'.repeat(60)}`;
  const line = formatSnapshotLine(slider(value), 0, false, undefined, {});
  assert.equal(
    line,
    `@e3 [other] "Brightness" [value:"say \\"hi\\" C:\\\\dir ${'x'.repeat(29)}..."]`,
  );
});

test.each([
  [
    'a labeled SecureTextField',
    { ...slider('••••••••', 'Password', 'SecureTextField'), password: true },
  ],
  ['a password node under a non-field role', { ...slider('hunter2', 'PIN'), password: true }],
])('%s never prints its value', (_name, node) => {
  for (const summarizeTextSurfaces of [false, true]) {
    const line = formatSnapshotLine(node, 0, false, undefined, { summarizeTextSurfaces });
    assert.doesNotMatch(line, /\[value:|••|hunter2/);
  }
  const diff = buildSnapshotDiff([node], [{ ...node, value: `${node.value}x` }]);
  assert.equal(diff.summary.unchanged, 1);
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
