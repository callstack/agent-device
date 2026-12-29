import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseReplayInput } from '../replay-input.ts';
import { formatScriptStringLiteral } from '../script-utils.ts';
import { readReplayScriptMetadata } from '../script.ts';

test('a tab after context preserves the fields and the rest of the header', () => {
  const metadata = readReplayScriptMetadata(
    'context\tplatform=ios timeout=15000\nenv LABEL=Save\ncontext retries=2\nwait 100',
  );

  assert.deepEqual(metadata, {
    platform: 'ios',
    timeoutMs: 15000,
    env: { LABEL: 'Save' },
    retries: 2,
  });
});

test('a tab after context does not hide a conflicting platform', () => {
  assert.throws(() => readReplayScriptMetadata('context platform=ios\ncontext\tplatform=android'), {
    code: 'INVALID_ARGS',
    message: /Conflicting replay test metadata "platform"/,
  });
});

test('readReplayScriptMetadata checks every assignment on the same context line', () => {
  for (const [fields, message] of [
    ['platform=ios platform=android', /Conflicting replay test metadata "platform"/],
    ['target=mobile target=mobile', /Duplicate replay test metadata "target"/],
    ['timeout=1000 retries=2 timeout=2000', /Conflicting replay test metadata "timeoutMs"/],
    ['retries=0 retries=0', /Duplicate replay test metadata "retries"/],
  ] as const) {
    const read = () => readReplayScriptMetadata(`context ${fields}`);
    assert.throws(read, { code: 'INVALID_ARGS', message });
  }
});

test.each([
  ['timeout', '30s'],
  ['timeout', '1.5'],
  ['timeout', '0'],
  ['timeout', '9007199254740993'],
  ['retries', '2oops'],
  ['retries', '1e2'],
  ['retries', '-1'],
  ['retries', ''],
])('rejects invalid context %s=%s at the header line', (key, value) => {
  const script = `# flow\ncontext ${key}=${value} platform=ios\nwait 100`;
  assert.throws(() => parseReplayInput(script, undefined), {
    code: 'INVALID_ARGS',
    message: new RegExp(`${key} on line 2`),
  });
});

test('context accepts the minimum timeout and zero retries outside a quoted device name', () => {
  const metadata = readReplayScriptMetadata('context device="Lab timeout=30s" timeout=1 retries=0');
  assert.deepEqual(metadata, { timeoutMs: 1, retries: 0 });
});

test('readReplayScriptMetadata ignores assignments inside a quoted device name', () => {
  const device = JSON.stringify('Test "QA" timeout=1 platform=android Lab');
  const metadata = readReplayScriptMetadata(`context platform=ios device=${device} timeout=30000`);

  assert.deepEqual(metadata, { platform: 'ios', timeoutMs: 30000 });
});

test('a recorded device name ending in a space does not break action parsing', () => {
  const device = formatScriptStringLiteral('Pixel QA ');
  const parsed = parseReplayInput(
    `context platform=android device=${device} kind=emulator theme=unknown\nwait text "context"\n`,
    undefined,
  );

  assert.deepEqual(parsed.metadata, { platform: 'android' });
  assert.deepEqual(parsed.actionLines, [2]);
  assert.deepEqual(parsed.actions[0]?.positionals, ['text', 'context']);
});
