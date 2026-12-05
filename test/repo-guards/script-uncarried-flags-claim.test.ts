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

// A claim runs from the start of the sentence that holds the marker to the end of its line, so a
// list that continues past a period on the same line is still checked.
function flagsNamedInClaim(text: string): string[] {
  const claims = text
    .split('\n')
    .filter((line) => line.includes(CLAIM_MARKER))
    .map((line) => {
      const sentenceStart = line.lastIndexOf('. ', line.indexOf(CLAIM_MARKER));
      return line.slice(sentenceStart + 1);
    });
  assert.ok(claims.length > 0, `no line containing "${CLAIM_MARKER}"`);
  return claims.flatMap((claim) =>
    [...claim.matchAll(/--[a-z][a-z0-9-]*/g)].map((match) => match[0]),
  );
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
