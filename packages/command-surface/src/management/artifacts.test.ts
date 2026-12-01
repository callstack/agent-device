import assert from 'node:assert/strict';
import { test } from 'vitest';
import { artifactsCommandFacet } from './artifacts.ts';
import type { CliFlags } from '@agent-device/contracts/command';
import { createTestHostEnvironment } from '@agent-device/test-kit';

test('artifacts CLI passes an explicit lease and run through to the daemon command', async () => {
  const input = artifactsCommandFacet.cliReader([], {
    leaseId: 'lease-a',
    runId: 'run-a',
  } as CliFlags);
  assert.equal(input.leaseId, 'lease-a');
  assert.equal(input.runId, 'run-a');
  const request = await artifactsCommandFacet.daemonWriter(input, createTestHostEnvironment());
  assert.equal(request.options.leaseId, 'lease-a');
  assert.equal(request.options.runId, 'run-a');
  assert.deepEqual(artifactsCommandFacet.cliSchema.allowedFlags, [
    'provider',
    'providerSessionId',
    'leaseId',
    'runId',
  ]);
});
