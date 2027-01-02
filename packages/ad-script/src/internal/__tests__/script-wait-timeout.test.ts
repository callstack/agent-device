import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseReplayScriptDetailed } from '../script.ts';

test('wait reads unquoted --timeout as trailing budget and preserves quoted text', () => {
  const unquoted = parseReplayScriptDetailed('wait text OTP --timeout 20000\n').actions;
  assert.deepEqual(unquoted[0]?.positionals, ['text', 'OTP', '20000']);

  const quoted = parseReplayScriptDetailed('wait text "OTP --timeout" 20000\n').actions;
  assert.deepEqual(quoted[0]?.positionals, ['text', 'OTP --timeout', '20000']);

  const quotedFlag = parseReplayScriptDetailed('wait text "--timeout" 20000\n').actions;
  assert.deepEqual(quotedFlag[0]?.positionals, ['text', '--timeout', '20000']);
});

test.each([
  ['wait --timeout 20000', 'a target'],
  ['wait --raw --timeout 5000', 'a target'],
  ['wait stable --timeout 5000', 'a quiet period'],
  ['wait stable --timeout 5000 --depth 3', 'a quiet period'],
  ['wait --scope Cart stable --timeout 5000', 'a quiet period'],
  ['wait text --timeout 5000', 'a search string'],
  ['wait text --raw --timeout 5000', 'a search string'],
  ['wait absent text --timeout 5000', 'a search string'],
  ['wait absent --timeout 5000', 'a selector or text'],
])('%s cannot use the timeout as a missing operand', (step, missing) => {
  assert.throws(() => parseReplayScriptDetailed(`# Loading\n${step}`), {
    code: 'INVALID_ARGS',
    message: `wait on line 2 requires ${missing} when using --timeout.`,
  });
});

test('wait keeps explicit targets and capture flags with a timeout', () => {
  const { actions } = parseReplayScriptDetailed(`wait text 0042 --raw --timeout 5000
wait absent text "--timeout" --timeout 5000
wait stable 300 --depth 2 --timeout 5000
wait --scope Cart text "--raw" --timeout 5000`);
  assert.deepEqual(
    actions.map(({ positionals, flags }) => [positionals, flags]),
    [
      [['text', '0042', '5000'], { snapshotRaw: true }],
      [['absent', 'text', '--timeout', '5000'], {}],
      [['stable', '300', '5000'], { snapshotDepth: 2 }],
      [['text', '--raw', '5000'], { snapshotScope: 'Cart' }],
    ],
  );
});
