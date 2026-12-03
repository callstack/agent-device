import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

export const TENANT_RESOURCE_REASONS = {
  // The artifact, upload, or path id expired or never existed; the daemon cannot tell which.
  expired: { reason: 'RESOURCE_EXPIRED' },
  // The artifact, upload, path, or capture belongs to another tenant than the one the request sends.
  tenantMismatch: { reason: 'TENANT_OUTPUT_MISMATCH' },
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
