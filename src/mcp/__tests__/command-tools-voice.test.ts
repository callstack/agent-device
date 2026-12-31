import assert from 'node:assert/strict';
import { test } from 'vitest';
import { listCommandTools } from '../command-tools.ts';

test('mic requires a play action and file path and reports completion', () => {
  const tools = listCommandTools({ outputSchemas: true });
  const mic = tools.find((t) => t.name === 'mic');
  assert.ok(mic);
  assert.deepEqual(mic.inputSchema.required, ['action', 'path']);
  assert.deepEqual(mic.outputSchema?.required, ['message']);
  assert.ok(!tools.some((t) => t.name === 'speak' || t.name === 'inject-audio'));
});
