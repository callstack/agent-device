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

test('alert replay script keeps a separate label value that looks like the inline spelling', () => {
  const parsed = parseReplayScriptDetailed('alert dismiss --label "--label=Cancel"\n').actions[0];
  assert.deepEqual(parsed?.positionals, ['dismiss']);
  assert.deepEqual(parsed?.flags, { label: '--label=Cancel' });
});

test('alert replay script refuses the inline spelling and a --label without text', () => {
  for (const script of [
    'alert accept --label=Cancel\n',
    'alert accept --label="Open Settings"\n',
    'alert accept --label\n',
    'alert accept --label ""\n',
  ]) {
    assert.throws(() => parseReplayScriptDetailed(script), { code: 'INVALID_ARGS' }, script);
  }
});

test('a script line whose command shares a name with an Object member writes and parses', () => {
  for (const command of ['constructor', 'toString', 'hasOwnProperty']) {
    const parsed = parseReplayScriptDetailed(`${command}\n`).actions[0];
    assert.ok(parsed);
    assert.equal(formatPortableActionLine(parsed), command);
  }
});
