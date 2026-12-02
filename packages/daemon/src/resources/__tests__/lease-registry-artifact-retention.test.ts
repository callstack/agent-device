import assert from 'node:assert/strict';
import { test } from 'vitest';
import { LeaseRegistry } from '../lease-registry.ts';

test('the periodic lease sweep removes artifact owners after retention', () => {
  let now = 0;
  const registry = new LeaseRegistry({ now: () => now });
  const lease = registry.allocateLease({ tenantId: 'tenant-a', runId: 'run-a' });
  registry.releaseLease({ leaseId: lease.leaseId });
  const owners = (registry as unknown as { artifactLeaseOwners: Map<string, unknown> })
    .artifactLeaseOwners;
  assert.equal(owners.has(lease.leaseId), true);

  now = 15 * 60_000 - 1;
  registry.consumeExpiredLeases();
  assert.equal(owners.has(lease.leaseId), true);

  now = 15 * 60_000;
  registry.consumeExpiredLeases();
  assert.equal(owners.has(lease.leaseId), false);
  assert.throws(() =>
    registry.assertArtifactLeaseReadAdmission({
      leaseId: lease.leaseId,
      tenantId: 'tenant-a',
      runId: 'run-a',
    }),
  );
});
