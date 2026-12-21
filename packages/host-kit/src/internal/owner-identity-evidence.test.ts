import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import type { ProcessIdentityReadUnavailable } from './host-process-types.ts';

// The reader remembers what the host answered for the life of its module instance, so each test
// starts from a fresh one: the two hold in any order, on any branch.

afterEach(() => {
  vi.restoreAllMocks();
});

async function freshEvidenceReader() {
  vi.resetModules();
  const hostProcess = await import('./host-process.ts');
  const { readCurrentOwnerIdentityEvidence } = await import('./owner-identity.ts');
  return { hostProcess, readCurrentOwnerIdentityEvidence };
}

test('the evidence reader answers a refused birth with the refusal beside the null', async () => {
  const { hostProcess, readCurrentOwnerIdentityEvidence } = await freshEvidenceReader();
  const refusal = {
    reason: 'process-identity-read-denied',
    tool: '/bin/ps',
    errno: 'EPERM',
  } satisfies ProcessIdentityReadUnavailable;
  const read = vi
    .spyOn(hostProcess, 'readProcessStartTime')
    .mockImplementation((_pid, onRefusal) => {
      onRefusal?.(refusal);
      return null;
    });
  const unanswered = { pid: process.pid, startTime: null, unavailable: refusal };
  assert.deepEqual(readCurrentOwnerIdentityEvidence(), unanswered);
  // A null birth is never remembered: the next call asks the host again.
  assert.deepEqual(readCurrentOwnerIdentityEvidence(), unanswered);
  assert.equal(read.mock.calls.length, 2);
});

test('the evidence reader remembers a readable birth for the life of the process', async () => {
  const { hostProcess, readCurrentOwnerIdentityEvidence } = await freshEvidenceReader();
  const read = vi.spyOn(hostProcess, 'readProcessStartTime').mockReturnValue('posix:1763493000000');
  const birth = readCurrentOwnerIdentityEvidence();
  assert.deepEqual(birth, { pid: process.pid, startTime: 'posix:1763493000000' });
  // The kept birth answers every later call for free.
  assert.deepEqual(readCurrentOwnerIdentityEvidence(), birth);
  assert.equal(read.mock.calls.length, 1);
});
