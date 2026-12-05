import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'vitest';
import { usageForCommand } from '../../src/cli/parser/args.ts';
import { DEVICE_SELECTION_FLAG_KEYS } from '@agent-device/command-registry/flag-groups';
import { getFlagDefinition } from '@agent-device/command-registry/flag-registry';
import { REPO_ROOT } from '@agent-device/test-kit';

// The scripting help and the replay guide each name the flags a script line does not carry.
// A flag the recorder carries (`recorded: true`) belongs in the grammar, so naming one there
// tells a reader a script cannot do something it can (`scroll --pixels` shipped that way).
// Only the device-selection flags may be named while recorded: the recorder carries them,
// but they select the device and are not part of a step.
const CLAIM_MARKER = 'a script does not carry';

const SOURCES = {
  'help scripting': async () => (await usageForCommand('scripting')) ?? '',
  'website replay-e2e guide': async () =>
    fs.readFileSync(path.join(REPO_ROOT, 'website/docs/docs/replay-e2e.md'), 'utf8'),
};

function flagsNamedInClaim(text: string): string[] {
  const sentence = text.split(/\.\s+/).find((candidate) => candidate.includes(CLAIM_MARKER));
  assert.ok(sentence, `no sentence containing "${CLAIM_MARKER}"`);
  return [...sentence.matchAll(/--[a-z][a-z0-9-]*/g)].map((match) => match[0]);
}

describe.each(Object.entries(SOURCES))('%s', (_name, readText) => {
  test('every flag listed as not carried by a script is not recorded or selects the device', async () => {
    const named = flagsNamedInClaim(await readText());
    assert.ok(named.length > 0, 'the claim names no flags');
    const wrong = named.filter((token) => {
      const definition = getFlagDefinition(token);
      if (!definition) return true;
      return definition.recorded && !DEVICE_SELECTION_FLAG_KEYS.has(definition.key);
    });
    assert.deepEqual(wrong, []);
  });
});
