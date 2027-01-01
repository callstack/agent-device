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

  const stableNoQuiet = parseReplayScriptDetailed('wait stable --timeout 5000\n').actions;
  assert.deepEqual(stableNoQuiet[0]?.positionals, ['stable', '--timeout', '5000']);

  const bareTimeout = parseReplayScriptDetailed('wait --timeout 20000\n').actions;
  assert.deepEqual(bareTimeout[0]?.positionals, ['--timeout', '20000']);
});
