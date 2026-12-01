import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import crypto from 'node:crypto';
import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  requireTenantOwnedEntry,
  type TenantOwnedResourceKind,
} from '../core/tenant-owned-entry.ts';

const DEFAULT_MATERIALIZED_PATH_TTL_MS = 15 * 60 * 1000;
const MAX_MATERIALIZED_PATH_TTL_MS = 2_147_483_647;

const MATERIALIZED_PATH_REASONS = {
  // Retained output belongs to another lease of the same tenant.
  leaseMismatch: { reason: 'MATERIALIZED_PATH_LEASE_MISMATCH' },
} as const satisfies ReasonTable<'daemon resources'>;

const MATERIALIZED_PATHS_RESOURCE: TenantOwnedResourceKind = {
  label: 'Materialized paths',
  plural: true,
  expiredHint:
    'Materialized paths are released automatically when their TTL expires; re-run the command that materialized them if the paths are still needed.',
};

type RetainedEntry = {
  rootPath: string;
  installablePath: string;
  archivePath?: string;
  tenantId?: string;
  leaseId?: string;
  sessionName?: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

export type RetainedMaterializedPaths = {
  materializationId: string;
  installablePath: string;
  archivePath?: string;
  expiresAt: string;
};

const RETAINED_PATHS_SLOT = Symbol('materializedPaths');
const retainedPaths = (): Map<string, RetainedEntry> =>
  runtimeSlot(
    RETAINED_PATHS_SLOT,
    () => new Map<string, RetainedEntry>(),
    (entries) => {
      for (const entry of entries.values()) {
        clearTimeout(entry.timer);
        try {
          rmSync(entry.rootPath, { recursive: true, force: true });
        } catch {
          // best-effort cleanup only
        }
      }
    },
  );

export async function retainMaterializedPaths(params: {
  installablePath: string;
  archivePath?: string;
  tenantId?: string;
  leaseId?: string;
  sessionName?: string;
  ttlMs?: number;
}): Promise<RetainedMaterializedPaths> {
  const ttlMs = resolveMaterializedPathRetentionMs(params.ttlMs);
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-device-materialized-'));
  try {
    const retainedInstallablePath = await copyPathInto(
      params.installablePath,
      path.join(rootPath, 'installable'),
    );
    const retainedArchivePath = params.archivePath
      ? await copyPathInto(params.archivePath, path.join(rootPath, 'archive'))
      : undefined;
    const leaseId = await canonicalLeaseId(params.leaseId);
    const materializationId = crypto.randomUUID();
    const expiresAt = Date.now() + ttlMs;
    const timer = setTimeout(() => {
      void expireRetainedMaterializedPaths(materializationId);
    }, ttlMs);
    retainedPaths().set(materializationId, {
      rootPath,
      installablePath: retainedInstallablePath,
      archivePath: retainedArchivePath,
      tenantId: params.tenantId,
      leaseId,
      sessionName: params.sessionName,
      expiresAt,
      timer,
    });
    return {
      materializationId,
      installablePath: retainedInstallablePath,
      ...(retainedArchivePath ? { archivePath: retainedArchivePath } : {}),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  } catch (error) {
    await fs.rm(rootPath, { recursive: true, force: true });
    throw error;
  }
}

export function resolveMaterializedPathRetentionMs(
  ttlMs: unknown = DEFAULT_MATERIALIZED_PATH_TTL_MS,
): number {
  if (
    typeof ttlMs !== 'number' ||
    !Number.isInteger(ttlMs) ||
    ttlMs <= 0 ||
    ttlMs > MAX_MATERIALIZED_PATH_TTL_MS
  ) {
    throw new AppError(
      'INVALID_ARGS',
      `retentionMs must be an integer from 1 to ${MAX_MATERIALIZED_PATH_TTL_MS}`,
    );
  }
  return ttlMs;
}

export async function cleanupRetainedMaterializedPaths(
  materializationId: string,
  tenantId?: string,
  leaseId?: string,
): Promise<void> {
  const entry = requireTenantOwnedEntry(
    retainedPaths(),
    materializationId,
    tenantId,
    MATERIALIZED_PATHS_RESOURCE,
  );
  if (entry.leaseId !== (await canonicalLeaseId(leaseId))) {
    throw new AppError('UNAUTHORIZED', 'Materialized paths belong to a different lease', {
      reason: MATERIALIZED_PATH_REASONS.leaseMismatch.reason,
    });
  }
  await removeRetainedEntry(materializationId, entry);
}

async function canonicalLeaseId(leaseId: string | undefined): Promise<string | undefined> {
  if (!leaseId) return leaseId;
  const { normalizeLeaseId } = await import('@agent-device/contracts/lease-scope');
  return normalizeLeaseId(leaseId) ?? leaseId;
}

export async function cleanupRetainedMaterializedPathsForSession(
  sessionName: string,
): Promise<void> {
  const matchingEntries = Array.from(retainedPaths().entries()).filter(
    ([, entry]) => entry.sessionName === sessionName,
  );
  await Promise.all(
    matchingEntries.map(async ([materializationId, entry]) => {
      await removeRetainedEntry(materializationId, entry);
    }),
  );
}

// Daemon-internal expiry: skips the tenant check (the timer has no tenant
// context) and must never reject — the caller is a bare setTimeout.
async function expireRetainedMaterializedPaths(materializationId: string): Promise<void> {
  const entry = retainedPaths().get(materializationId);
  if (!entry) return;
  try {
    await removeRetainedEntry(materializationId, entry);
  } catch {
    // best-effort cleanup only
  }
}

async function removeRetainedEntry(materializationId: string, entry: RetainedEntry): Promise<void> {
  clearTimeout(entry.timer);
  retainedPaths().delete(materializationId);
  await fs.rm(entry.rootPath, { recursive: true, force: true });
}

async function copyPathInto(sourcePath: string, parentDir: string): Promise<string> {
  const stat = await fs.stat(sourcePath);
  await fs.mkdir(parentDir, { recursive: true });
  const destinationPath = path.join(parentDir, path.basename(sourcePath));
  if (stat.isDirectory()) {
    await fs.cp(sourcePath, destinationPath, { recursive: true });
    return destinationPath;
  }
  await fs.copyFile(sourcePath, destinationPath);
  return destinationPath;
}
