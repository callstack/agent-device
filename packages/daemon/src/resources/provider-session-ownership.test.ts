import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { ProviderSessionOwnershipRegistry } from './provider-session-ownership.ts';

const ENDED_LEASE_LIMIT = 10_000;

test('the proof of an ended lease is bounded by count, oldest first', () => {
  const registry = new ProviderSessionOwnershipRegistry();
  for (let index = 0; index <= ENDED_LEASE_LIMIT; index += 1) {
    registry.recordEndedLease(endedLease(`lease-${index}`));
  }

  assert.equal(registry.endedLease('lease-0'), undefined);
  assert.equal(registry.endedLease('lease-1')?.leaseId, 'lease-1');
  assert.equal(
    registry.endedLease(`lease-${ENDED_LEASE_LIMIT}`)?.leaseId,
    `lease-${ENDED_LEASE_LIMIT}`,
  );
});

test('a local lease leaves no proof', () => {
  const registry = new ProviderSessionOwnershipRegistry();
  registry.recordEndedLease({ ...endedLease('lease-local'), leaseProvider: undefined });
  assert.equal(registry.endedLease('lease-local'), undefined);
});

function endedLease(leaseId: string): DeviceLease {
  return {
    leaseId,
    tenantId: 'tenant-a',
    runId: 'run-a',
    backend: 'android-instance',
    leaseProvider: 'fake-cloud',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 2,
  };
}
