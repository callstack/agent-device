import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import {
  ExpiredOutputReceipts,
  expiredTenantOwnedEntryError,
  requireTenantOwnedEntry,
  type ArtifactOwner,
  type TenantOwnedResourceKind,
} from '../tenant-owned-entry.ts';

const RESOURCE: TenantOwnedResourceKind = {
  label: 'Artifact',
  expiredHint: 'Re-run the command that produced the artifact.',
};

function captureAppError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof AppError, true);
    return error as AppError;
  }
  throw new Error('expected an AppError to be thrown');
}

test('requireTenantOwnedEntry returns entries only to their own tenant', () => {
  const map = new Map([
    ['untenanted', {}],
    ['owned', { tenantId: 'tenant-a' }],
  ]);
  assert.equal(
    requireTenantOwnedEntry(map, 'untenanted', undefined, RESOURCE),
    map.get('untenanted'),
  );
  assert.equal(requireTenantOwnedEntry(map, 'owned', 'tenant-a', RESOURCE), map.get('owned'));
  const refused = captureAppError(() =>
    requireTenantOwnedEntry(map, 'untenanted', 'tenant-b', RESOURCE),
  );
  assert.equal(refused.code, 'UNAUTHORIZED');
  assert.equal(refused.details?.reason, 'TENANT_OUTPUT_MISMATCH');
});

test('missing entries surface as expired resources with a recovery hint', () => {
  const err = captureAppError(() =>
    requireTenantOwnedEntry(new Map(), 'gone', undefined, RESOURCE),
  );
  assert.equal(err.code, 'COMMAND_FAILED');
  assert.equal(err.message, 'Artifact not found or expired: gone');
  assert.equal(err.details?.reason, 'RESOURCE_EXPIRED');
  assert.equal(err.details?.hint, RESOURCE.expiredHint);
});

test('tenant mismatch stays UNAUTHORIZED and honors plural labels', () => {
  const map = new Map([['owned', { tenantId: 'tenant-a' }]]);
  const singular = captureAppError(() =>
    requireTenantOwnedEntry(map, 'owned', 'tenant-b', RESOURCE),
  );
  assert.equal(singular.code, 'UNAUTHORIZED');
  assert.equal(singular.message, 'Artifact belongs to a different tenant');

  const plural = captureAppError(() =>
    requireTenantOwnedEntry(map, 'owned', undefined, {
      ...RESOURCE,
      label: 'Materialized paths',
      plural: true,
    }),
  );
  assert.equal(plural.code, 'UNAUTHORIZED');
  assert.equal(plural.message, 'Materialized paths belong to a different tenant');
});

test('expiredTenantOwnedEntryError builds the same shape as the missing-entry throw', () => {
  const err = expiredTenantOwnedEntryError(RESOURCE, 'abc');
  assert.equal(err.code, 'COMMAND_FAILED');
  assert.equal(err.message, 'Artifact not found or expired: abc');
  assert.equal(err.details?.reason, 'RESOURCE_EXPIRED');
  assert.equal(err.details?.hint, RESOURCE.expiredHint);
});

const RECEIPT_LIFETIME_MS = 15 * 60_000;
const RECEIPTS_PER_OWNER = 32;
const OWNER: ArtifactOwner = { tenantId: 'tenant-a', leaseVerifier: 'lease-1' };
const OTHER_LEASE: ArtifactOwner = { ...OWNER, leaseVerifier: 'lease-2' };

afterEach(() => vi.useRealTimers());

const idsOf = (receipts: ExpiredOutputReceipts, owner: ArtifactOwner) =>
  receipts.list(({ leaseVerifier }) => leaseVerifier === owner.leaseVerifier).map(({ id }) => id);

test('a receipt is kept for its lifetime and no longer', () => {
  vi.useFakeTimers();
  const receipts = new ExpiredOutputReceipts();
  receipts.add(OWNER, 'har-1', 'network.har');

  vi.advanceTimersByTime(RECEIPT_LIFETIME_MS - 1);
  assert.deepEqual(idsOf(receipts, OWNER), ['har-1']);
  vi.advanceTimersByTime(1);
  assert.deepEqual(idsOf(receipts, OWNER), []);
});

test('each owner keeps its newest receipts, and no other owner pays for them', () => {
  const receipts = new ExpiredOutputReceipts();
  receipts.add(OTHER_LEASE, 'other', 'network.har');
  const ids = Array.from({ length: RECEIPTS_PER_OWNER + 1 }, (_, index) => `har-${index}`);
  for (const id of ids) receipts.add(OWNER, id, 'network.har');

  assert.deepEqual(idsOf(receipts, OWNER), ids.slice(1));
  assert.deepEqual(idsOf(receipts, OTHER_LEASE), ['other']);
});
