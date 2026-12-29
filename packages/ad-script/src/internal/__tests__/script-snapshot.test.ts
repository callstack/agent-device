import assert from 'node:assert/strict';
import { test } from 'vitest';
import { formatPortableActionLine } from '../script-formatting.ts';
import { parseReplayScriptDetailed } from '../script.ts';

test('snapshot --actions preserves the custom action request alongside other flags', () => {
  const [action] = parseReplayScriptDetailed('snapshot -i --actions --depth 2\n').actions;
  assert.deepEqual(action?.flags, {
    snapshotInteractiveOnly: true,
    snapshotCustomActions: true,
    snapshotDepth: 2,
  });
});

test('snapshot writes --actions only when requested', () => {
  const snapshot = { ts: 0, command: 'snapshot', positionals: [] };
  const line = formatPortableActionLine({ ...snapshot, flags: { snapshotCustomActions: true } });
  assert.equal(line, 'snapshot --actions');
  assert.equal(formatPortableActionLine({ ...snapshot, flags: {} }), 'snapshot');
});

test.each(['--depth=2.9', '--depth 2.9', '-d 2.9'])(
  'snapshot %s rounds down and preserves the next flag',
  (depth) => {
    const [action] = parseReplayScriptDetailed(`snapshot ${depth} --raw\n`).actions;
    assert.deepEqual(action?.flags, { snapshotDepth: 2, snapshotRaw: true });
  },
);

test('snapshot accepts an explicit zero depth', () => {
  const [action] = parseReplayScriptDetailed('snapshot --depth=0\n').actions;
  assert.equal(action?.flags.snapshotDepth, 0);
});

test.each([
  '-d',
  '--depth --raw',
  '--depth=',
  '-d ""',
  '--depth "  "',
  '--depth bad',
  '--depth=Infinity',
  '-d -1',
])('snapshot %s refuses invalid depth on the source line', (depth) => {
  assert.throws(() => parseReplayScriptDetailed(`# header\nsnapshot ${depth}\n`), {
    code: 'INVALID_ARGS',
    message: /depth.*line 2/,
  });
});
