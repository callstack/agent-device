import assert from 'node:assert/strict';
import { test } from 'vitest';
import { listCommandTools } from '../command-tools.ts';

test('voice tools require a phrase or WAV data and report playback completion', () => {
  for (const [name, field] of [
    ['speak', 'text'],
    ['inject-audio', 'audioBase64'],
  ] as const) {
    const tool = listCommandTools({ outputSchemas: true }).find((t) => t.name === name);
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema.required, [field]);
    assert.deepEqual(tool.outputSchema?.required, ['message']);
  }
});
