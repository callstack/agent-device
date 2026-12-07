import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseReplayScriptDetailed } from '../script.ts';
import { formatPortableActionLine } from '../script-formatting.ts';

test('alert replay script round-trips the button label it answered', () => {
  const line = formatPortableActionLine({
    ts: Date.now(),
    command: 'alert',
    positionals: ['accept'],
    flags: { label: 'Beim Verwenden der App erlauben' },
  });
  assert.equal(line, 'alert "accept" --label "Beim Verwenden der App erlauben"');
  const reparsed = parseReplayScriptDetailed(`${line}\n`).actions[0];
  assert.deepEqual(reparsed?.positionals, ['accept']);
  assert.deepEqual(reparsed?.flags, { label: 'Beim Verwenden der App erlauben' });
});

test('alert replay script reads the inline --label= spelling the CLI accepts', () => {
  const parsed = parseReplayScriptDetailed('alert dismiss --label=Cancel\n').actions[0];
  assert.deepEqual(parsed?.positionals, ['dismiss']);
  assert.deepEqual(parsed?.flags, { label: 'Cancel' });
});

test('alert replay script refuses a --label without text instead of replaying an unlabeled accept', () => {
  for (const script of ['alert accept --label\n', 'alert accept --label=\n']) {
    assert.throws(() => parseReplayScriptDetailed(script), { code: 'INVALID_ARGS' });
  }
});
