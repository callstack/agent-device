import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { ExpiredDaemonArtifact } from '@agent-device/contracts/observability';

export const TENANT_RESOURCE_REASONS = {
  // The artifact, upload, or path id expired or never existed; the daemon cannot tell which.
  expired: { reason: 'RESOURCE_EXPIRED' },
  // The artifact, upload, path, or capture belongs to another tenant than the one the request sends.
  tenantMismatch: { reason: 'TENANT_OUTPUT_MISMATCH' },
  // The network HAR was downloaded, replaced by newer ones, retired with its lease, or passed its
  // lifetime. Only a request that owns the HAR gets this reason.
  harExpired: { reason: 'har-expired' },
} as const satisfies ReasonTable<'daemon resources'>;

type TenantOwnedEntry = { tenantId?: string };

/** The tenant and lease of the request that produced an output. Null records an unleased producer. */
export type ArtifactOwner = Readonly<{
  tenantId: string | undefined;
  leaseVerifier: string | null;
}>;

/** An entry serves only its own tenant. An entry without a tenant serves only tenant-less requests. */
export function matchesTenantOwnedEntry(
  entry: TenantOwnedEntry,
  tenantId: string | undefined,
): boolean {
  return entry.tenantId === tenantId;
}

export type TenantOwnedResourceKind = {
  label: string;
  /** Set when the label is grammatically plural ("Materialized paths belong ..."). */
  plural?: boolean;
  expiredHint: string;
};

/**
 * TTL registries GC entries silently, so a missing id is indistinguishable
 * from one that never existed — report both as expiry, not INVALID_ARGS.
 */
export function expiredTenantOwnedEntryError(kind: TenantOwnedResourceKind, id: string): AppError {
  return new AppError('COMMAND_FAILED', `${kind.label} not found or expired: ${id}`, {
    reason: TENANT_RESOURCE_REASONS.expired.reason,
    hint: kind.expiredHint,
  });
}

export function requireTenantOwnedEntry<T extends TenantOwnedEntry>(
  map: Map<string, T>,
  id: string,
  tenantId: string | undefined,
  kind: TenantOwnedResourceKind,
): T {
  const entry = map.get(id);
  if (!entry) {
    throw expiredTenantOwnedEntryError(kind, id);
  }
  if (!matchesTenantOwnedEntry(entry, tenantId)) {
    throw tenantOutputRefusal(`${kind.label} ${kind.plural ? 'belong' : 'belongs'}`);
  }
  return entry;
}

/** `subject` names the resource and its verb, such as "Trace belongs". */
export function tenantOutputRefusal(subject: string): AppError {
  return new AppError('UNAUTHORIZED', `${subject} to a different tenant`, {
    reason: TENANT_RESOURCE_REASONS.tenantMismatch.reason,
  });
}

const EXPIRED_OUTPUT_RECEIPT_TTL_MS = 15 * 60 * 1000;
const EXPIRED_OUTPUT_RECEIPTS_PER_OWNER = 32;

type ExpiredOutputReceipt = Readonly<{
  owner: ArtifactOwner;
  endedAt: number;
  artifact: ExpiredDaemonArtifact;
}>;

/**
 * The single-use outputs that ended. A receipt names no path and outlives the file for a bounded
 * time and count, so the owner can be told that the output expired.
 */
export class ExpiredOutputReceipts {
  private receipts: ExpiredOutputReceipt[] = [];

  add(owner: ArtifactOwner, id: string, filename: string | undefined): void {
    const endedAt = Date.now();
    const ofOwner = this.current().filter((receipt) => sameOwner(receipt.owner, owner));
    const evicted = ofOwner.at(-EXPIRED_OUTPUT_RECEIPTS_PER_OWNER);
    const artifact = {
      id,
      ...(filename !== undefined ? { filename } : {}),
      reason: TENANT_RESOURCE_REASONS.harExpired.reason,
      expiredAt: new Date(endedAt).toISOString(),
    };
    this.receipts = this.receipts.filter((receipt) => receipt !== evicted);
    this.receipts.push({ owner, endedAt, artifact });
  }

  list(owns: (owner: ArtifactOwner) => boolean): ExpiredDaemonArtifact[] {
    return this.current()
      .filter(({ owner }) => owns(owner))
      .map(({ artifact }) => artifact);
  }

  private current(): ExpiredOutputReceipt[] {
    const oldest = Date.now() - EXPIRED_OUTPUT_RECEIPT_TTL_MS;
    this.receipts = this.receipts.filter(({ endedAt }) => endedAt > oldest);
    return this.receipts;
  }
}

function sameOwner(a: ArtifactOwner, b: ArtifactOwner): boolean {
  return a.tenantId === b.tenantId && a.leaseVerifier === b.leaseVerifier;
}

export function expiredHarError(id: string): AppError {
  return new AppError('COMMAND_FAILED', `The network HAR is no longer available: ${id}`, {
    reason: TENANT_RESOURCE_REASONS.harExpired.reason,
    hint: 'A network HAR downloads once. While its lease is active, run artifacts again for a new one.',
  });
}
