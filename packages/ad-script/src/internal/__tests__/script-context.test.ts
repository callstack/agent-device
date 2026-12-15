import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readReplayScriptMetadata } from '../script.ts';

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

test('readReplayScriptMetadata ignores assignments inside a quoted device name', () => {
  const device = JSON.stringify('Test "QA" timeout=1 platform=android Lab');
  const metadata = readReplayScriptMetadata(`context platform=ios device=${device} timeout=30000`);

  assert.deepEqual(metadata, { platform: 'ios', timeoutMs: 30000 });
});
