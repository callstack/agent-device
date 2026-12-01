import assert from 'node:assert/strict';
import { test } from 'vitest';
import { artifactsCommandFacet } from './artifacts.ts';
import type { CliFlags } from '@agent-device/contracts/command';

test('artifacts CLI passes an explicit lease and run through to the daemon command', () => {
  const input = artifactsCommandFacet.cliReader([], {
    leaseId: 'lease-a',
    runId: 'run-a',
  } as CliFlags);
  assert.equal(input.leaseId, 'lease-a');
  assert.equal(input.runId, 'run-a');
  const request = artifactsCommandFacet.daemonWriter(input);
  assert.equal(request.options.leaseId, 'lease-a');
  assert.equal(request.options.runId, 'run-a');
  assert.deepEqual(artifactsCommandFacet.cliSchema.allowedFlags, [
    'provider',
    'providerSessionId',
    'leaseId',
    'runId',
  ]);
});
