import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SessionAction } from '@agent-device/contracts/session';
import { formatPortableActionLine } from '../script-formatting.ts';
import { parseReplayScriptDetailed } from '../script.ts';

function formatGestureLine(action: SessionAction): string {
  return `${formatPortableActionLine(action, { runtimeIncludeAllPositionals: true })}\n`;
}

test('a recorded gesture tap round-trips its contacts and series flags', () => {
  const action: SessionAction = {
    ts: Date.now(),
    command: 'gesture',
    positionals: ['tap', '80', '300', '200', '450'],
    flags: { holdMs: 40, count: 3, pauseMs: 100 },
  };
  const script = formatGestureLine(action);
  assert.equal(script, 'gesture "tap" 80 300 200 450 --hold-ms 40 --count 3 --pause-ms 100\n');

  const [parsed] = parseReplayScriptDetailed(script).actions;
  assert.deepEqual(parsed?.positionals, ['tap', '80', '300', '200', '450']);
  assert.deepEqual(parsed?.flags, { holdMs: 40, count: 3, pauseMs: 100 });
});

test('a recorded gesture path keeps its JSON argument through the script line', () => {
  const json =
    '{"durationMs":500,"samples":[{"offsetMs":0,"point":{"x":1,"y":2}},{"offsetMs":500,"point":{"x":1,"y":4}}]}';
  const line = formatGestureLine({
    ts: 0,
    command: 'gesture',
    positionals: ['path', json],
    flags: {},
  });
  const [parsed] = parseReplayScriptDetailed(line).actions;
  assert.deepEqual(parsed?.positionals, ['path', json]);
});

test('an .ad gesture tap with an odd coordinate count is refused before replay', () => {
  assert.throws(() => parseReplayScriptDetailed('gesture tap 80 300 200\n'), {
    code: 'INVALID_ARGS',
    message: /gesture tap accepts 4 to 10 arguments: .* \(line 1\)\./,
  });
});

test('an .ad gesture line refuses a flag its kind does not read, as the CLI does', () => {
  for (const [line, message] of [
    ['gesture pinch 1.5 --count 3', 'gesture pinch does not read --count (line 1).'],
    [
      'gesture tap 80 300 200 450 --pointer-count 3',
      'gesture tap does not read --pointer-count (line 1).',
    ],
    ['gesture fling up 100 400 --hold-ms 40', 'gesture fling does not read --hold-ms (line 1).'],
  ] as const) {
    assert.throws(() => parseReplayScriptDetailed(`${line}\n`), { code: 'INVALID_ARGS', message });
  }
});

test('an .ad gesture pan line accepts --hold-ms and parses it into the flags', () => {
  const script = 'gesture pan 100 400 0 160 500 --hold-ms 800\n';
  const [parsed] = parseReplayScriptDetailed(script).actions;
  assert.deepEqual(parsed?.positionals, ['pan', '100', '400', '0', '160', '500']);
  assert.deepEqual(parsed?.flags, { holdMs: 800 });
});
