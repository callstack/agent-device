import assert from 'node:assert/strict';
import { test } from 'vitest';
import { artifactsCommandFacet } from './artifacts.ts';

test('artifacts CLI passes an explicit lease and run through to the daemon command', () => {
  const input = artifactsCommandFacet.cliReader([], {
    leaseId: 'lease-a',
    runId: 'run-a',
  });
  assert.equal(input.leaseId, 'lease-a');
  assert.equal(input.runId, 'run-a');
  assert.deepEqual(artifactsCommandFacet.cliSchema.allowedFlags, [
    'provider',
    'providerSessionId',
    'leaseId',
    'runId',
  ]);
});
