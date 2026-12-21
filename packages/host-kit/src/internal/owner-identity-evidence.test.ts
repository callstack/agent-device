import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { readCurrentOwnerIdentityEvidence } from './owner-identity.ts';
import * as hostProcess from './host-process.ts';
import type { ProcessIdentityReadUnavailable } from './host-process-types.ts';

// This file runs apart from the reader's other tests on purpose: a remembered birth lives for the
// life of the process, so the file that sets one owns whatever runs after it.

afterEach(() => {
  vi.restoreAllMocks();
});

test('the evidence reader answers a refused birth with the refusal beside the null', () => {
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

test('the evidence reader remembers a readable birth for the life of the process', () => {
  // Declared last on purpose: a remembered birth lives for the rest of this file's process.
  const read = vi.spyOn(hostProcess, 'readProcessStartTime').mockReturnValue('posix:1763493000000');
  const birth = readCurrentOwnerIdentityEvidence();
  assert.deepEqual(birth, { pid: process.pid, startTime: 'posix:1763493000000' });
  // The kept birth answers every later call for free.
  assert.deepEqual(readCurrentOwnerIdentityEvidence(), birth);
  assert.equal(read.mock.calls.length, 1);
});
