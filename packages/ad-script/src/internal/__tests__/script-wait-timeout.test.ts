import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseReplayScriptDetailed } from '../script.ts';
import { formatPortableActionLine } from '../script-formatting.ts';
import { resolveReplayAction } from '../vars.ts';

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

test('a variable can name a wait keyword without turning its timeout into an operand', () => {
  const loc = { file: 'test.ad', line: 7 };
  for (const prefix of ['wait ${MODE:-stable}', 'wait absent ${MODE:-text}']) {
    const step = parseReplayScriptDetailed(`${prefix} --timeout 5000`).actions[0]!;
    const saved = parseReplayScriptDetailed(formatPortableActionLine(step)).actions[0]!;
    assert.throws(() => resolveReplayAction(saved, { values: {} }, loc), {
      code: 'INVALID_ARGS',
      message: /line 7/,
    });
    const positional = parseReplayScriptDetailed(`${prefix} 5000`).actions[0]!;
    const resolved = resolveReplayAction(positional, { values: {} }, loc);
    assert.equal(resolved.positionals.at(-1), '5000');
  }
  const step = parseReplayScriptDetailed('wait ${TARGET} --raw --timeout 5000').actions[0]!;
  const resolved = resolveReplayAction(step, { values: { TARGET: 'id=save' } }, loc);
  assert.deepEqual(resolved.positionals, ['id=save', '5000']);
  assert.deepEqual(resolved.flags, { snapshotRaw: true });
});

test('a variable timeout is resolved as a budget and survives a saved-script round trip', () => {
  const loc = { file: 'test.ad', line: 7 };
  const step = parseReplayScriptDetailed('wait absent text Loading --timeout ${MS}').actions[0]!;
  assert.deepEqual(step.positionals, ['absent', 'text', 'Loading', '${MS}']);
  assert.equal(step.waitTimeoutFromFlag, true);
  assert.deepEqual(step.flags, {});
  const saved = parseReplayScriptDetailed(formatPortableActionLine(step)).actions[0]!;
  assert.equal(saved.waitTimeoutFromFlag, true);
  assert.deepEqual(resolveReplayAction(saved, { values: { MS: '5000' } }, loc).positionals, [
    'absent',
    'text',
    'Loading',
    '5000',
  ]);
  for (const MS of ['5s', '', ' 5000', '-1']) {
    assert.throws(() => resolveReplayAction(saved, { values: { MS } }, loc), {
      code: 'INVALID_ARGS',
      message: /line 7.*--timeout/,
    });
  }
});

test.each(['wait text --timeout ${MS}', 'wait absent text --timeout ${MS}'])(
  '%s rejects a missing search string before interpolation',
  (step) => {
    assert.throws(() => parseReplayScriptDetailed(`# Loading\n${step}`), {
      code: 'INVALID_ARGS',
      message: /line 2 requires a search string/,
    });
  },
);

test.each([
  'wait absent text Loading --timeout 5s',
  'wait absent text Loading --timeout ""',
  'wait absent text Loading --depth "" --timeout 5000',
  'wait absent text Loading --timeout',
  'wait absent text --depth --timeout 5000',
  'wait absent text --scope --timeout 5000',
  'wait absent text --scope --timeout 5000 Loading',
  'wait absent text Loading --timeout 5000 --depth',
  'wait absent text Loading --timeout 5000 --scope',
  'wait absent text Loading --depth bad --timeout 5000',
  'wait absent text --unknown --timeout 5000',
])('%s refuses invalid or missing flag values', (step) => {
  assert.throws(() => parseReplayScriptDetailed(`# Loading\n${step}`), {
    code: 'INVALID_ARGS',
    message: /line 2/,
  });
});

test('quoted flag-looking search text and scope values stay literal', () => {
  const step = parseReplayScriptDetailed('wait text "--depth" --scope "--timeout" --timeout 5000')
    .actions[0]!;
  const saved = parseReplayScriptDetailed(formatPortableActionLine(step)).actions[0]!;
  assert.deepEqual(saved.positionals, ['text', '--depth', '5000']);
  assert.deepEqual(saved.flags, { snapshotScope: '--timeout' });
});

test.each(['', '   '])('wait preserves a recorded scope of %j', (scope) => {
  for (const timeout of ['5000', '--timeout 5000']) {
    const step = parseReplayScriptDetailed(
      `wait text Loading ${timeout} --scope ${JSON.stringify(scope)}`,
    ).actions[0]!;
    assert.deepEqual(step.positionals, ['text', 'Loading', '5000']);
    assert.deepEqual(step.flags, { snapshotScope: scope });
    const saved = parseReplayScriptDetailed(formatPortableActionLine(step)).actions[0]!;
    assert.deepEqual(saved.positionals, step.positionals);
    assert.deepEqual(saved.flags, step.flags);
  }
});
