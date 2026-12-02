import type { IncomingMessage } from 'node:http';
import { AppError } from '@agent-device/kernel/errors';
import {
  DAEMON_HTTP_LEASE_HEADER,
  DAEMON_HTTP_RUN_HEADER,
  normalizeTenantId,
  DAEMON_HTTP_TENANT_HEADER,
  DAEMON_HTTP_UPLOAD_SESSION_HEADER,
} from '@agent-device/contracts/daemon-http';
import { LEASE_REASONS, normalizeLeaseId } from '@agent-device/contracts/lease-scope';
import { assertRequestPresentsLease, withDisplacedLeaseClaims } from '../core/lease-context.ts';
import type { SessionStore } from '../core/session-store.ts';
import type { LeaseRegistry } from '../resources/lease-registry.ts';
import { leaseVerifier, type ArtifactOwner } from '../resources/artifact-tracking.ts';
import {
  resolveRequestSessionName,
  resolveRequestSessionRef,
  scopeRequestSession,
} from '../sessions/request-admission.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { TenantSessionNamespace } from '../core/session-tenant-scope.ts';

export type UploadAuthority = {
  principal: 'local' | 'declared' | 'attested';
  owner: ArtifactOwner;
  assertCurrent(): void;
  release(): void;
};

/** Admits staging before file bytes arrive. A session never confers its lease credential. */
export function admitUploadAuthority(params: {
  req: IncomingMessage;
  auth: { tenantId?: string; sessionNamespace?: TenantSessionNamespace };
  leaseRegistry?: LeaseRegistry;
  sessionStore?: SessionStore;
  signal: AbortSignal;
}): UploadAuthority {
  const { req, auth, leaseRegistry, sessionStore, signal } = params;
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new AppError('INVALID_ARGS', `Invalid ${name}`);
    return value;
  };
  const rawLease = header(DAEMON_HTTP_LEASE_HEADER);
  const leaseId = normalizeLeaseId(rawLease);
  if (rawLease?.trim() && !leaseId) throw new AppError('INVALID_ARGS', 'Invalid lease id.');
  const runId = header(DAEMON_HTTP_RUN_HEADER);
  const tenantId = normalizeTenantId(auth.tenantId);
  const session = header(DAEMON_HTTP_UPLOAD_SESSION_HEADER);
  const request: DaemonRequest = withDisplacedLeaseClaims(
    scopeRequestSession({
      token: '',
      session: session ?? 'default',
      command: 'install',
      positionals: [],
      meta: {
        tenantId,
        leaseId,
        runId,
        ...(auth.sessionNamespace?.partitioned ? { sessionIsolation: 'tenant' } : {}),
      },
    }),
    {
      tenantId: [header(DAEMON_HTTP_TENANT_HEADER)].filter(
        (value) => value !== undefined && value !== tenantId,
      ),
    },
  );
  if (session !== undefined && !sessionStore) {
    throw new AppError('UNAUTHORIZED', 'This daemon cannot admit the addressed upload session.', {
      reason: LEASE_REASONS.scopeMismatch.reason,
      field: 'session',
    });
  }
  const ref =
    sessionStore && leaseRegistry
      ? resolveRequestSessionRef(
          request,
          sessionStore.lookup(
            resolveRequestSessionName({
              scopedReq: request,
              unscopedReq: request,
              sessionStore,
              leaseRegistry,
            }),
          ),
          leaseRegistry,
        )
      : undefined;
  const lease = leaseId ? leaseRegistry?.inspectActiveLease(leaseId) : undefined;
  if (leaseId) {
    if (!tenantId || !lease || lease.tenantId !== tenantId) {
      throw new AppError(
        'UNAUTHORIZED',
        'Upload requires an active lease owned by the authenticated tenant.',
        { reason: LEASE_REASONS.scopeMismatch.reason },
      );
    }
    assertRequestPresentsLease(request, lease);
  }
  const leaseIsCurrent = lease && leaseRegistry!.pinActiveLease(lease.leaseId);
  const work = lease && leaseRegistry!.retainLeaseWork(lease, () => !signal.aborted);
  return {
    principal: auth.sessionNamespace?.partitioned ? 'attested' : tenantId ? 'declared' : 'local',
    owner: { tenantId, leaseVerifier: lease ? leaseVerifier(lease.leaseId) : null },
    assertCurrent() {
      signal.throwIfAborted();
      if (ref) sessionStore!.requireCurrent(ref);
      if (lease && !leaseIsCurrent!()) {
        throw new AppError('UNAUTHORIZED', 'Upload lease ended during transfer.', {
          reason: LEASE_REASONS.notFound.reason,
        });
      }
    },
    release() {
      work?.release();
    },
  };
}
