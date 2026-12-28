import type { LeaseLifecycleProvider, TargetShutdownResult } from '@agent-device/contracts/device';
import { LEASE_REASONS, leaseScopeToReleaseRequest } from '@agent-device/contracts/lease-scope';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';
import {
  isBoundedCompositeRequest,
  refuseBoundedCompositeResourceOperation,
  resolveSessionLeaseScope,
} from '../core/lease-context.ts';
import { recordEndedLease } from '../core/request-ended-leases.ts';
import type { LeaseRegistry } from '../resources/lease-registry.ts';
import { releaseLease } from '../resources/lease-release.ts';

const TARGET_SHUTDOWN_REASONS = {
  // The selected target does not own the lease this request names, so it will not release it.
  leaseMismatch: { reason: 'TARGET_SHUTDOWN_LEASE_MISMATCH' },
} as const satisfies ReasonTable<'shutdown'>;

/** A runtime can end only the lease admitted for this request and owned by that runtime's provider. */
export async function releaseTargetLease(params: {
  req: DaemonRequest;
  session?: SessionState;
  owner: RuntimeOwnerRef;
  leaseId: string;
  leaseRegistry?: LeaseRegistry;
  leaseLifecycleProvider?: LeaseLifecycleProvider;
}): Promise<{ provider?: Record<string, unknown>; shutdown: TargetShutdownResult }> {
  if (isBoundedCompositeRequest(params.req)) {
    refuseBoundedCompositeResourceOperation(params.req, 'provider-lease');
  }
  const scope = resolveSessionLeaseScope(params.req, params.session);
  if (
    params.owner.kind !== 'provider-runtime' ||
    scope.leaseId !== params.leaseId ||
    scope.leaseProvider !== params.owner.provider ||
    !params.leaseRegistry ||
    !params.leaseLifecycleProvider?.release
  ) {
    throw new AppError('UNAUTHORIZED', 'The selected target does not own this request lease.', {
      reason: TARGET_SHUTDOWN_REASONS.leaseMismatch.reason,
    });
  }
  const request = leaseScopeToReleaseRequest(scope);
  const lease = params.leaseRegistry.getLease(request, true);
  if (!lease) {
    throw new AppError('UNAUTHORIZED', 'The target lease is no longer active.', {
      reason: LEASE_REASONS.notFound.reason,
      leaseId: params.leaseId,
    });
  }
  const outcome = await releaseLease(params.leaseRegistry, params.leaseLifecycleProvider, lease, {
    sessionsSettled: !params.session,
    requestRelease: params.session ? 'close' : 'release',
    context: { publicNetworkOnly: params.req.internal?.publicNetworkOnly },
  });
  if (outcome.release === 'unknown')
    throw outcome.error ?? params.leaseRegistry.leaseEndRefusal(lease.leaseId);
  if (!params.session) recordEndedLease(params.req, lease.leaseId);
  return {
    provider: outcome.provider,
    shutdown: {
      success: true,
      exitCode: 0,
      stdout: 'Released provider instance lease.',
      stderr: '',
    },
  };
}
