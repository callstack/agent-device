import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import type { DeviceClaimPolicy } from '@agent-device/command-registry/types';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { AppError } from '@agent-device/kernel/errors';
import { deviceClaimRuleForOwner } from './device-claim-rule.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import {
  abandonDeviceClaim,
  acquireTransientDeviceClaim,
  clearDeviceClaim,
  claimMatchesOwnership,
  type AttemptParentCoverage,
  type DeviceClaimReconciler,
  type DeviceClaimSessionOwnership,
  type InspectedDeviceClaim,
} from '@agent-device/daemon-contracts/device-claims';

/**
 * The #1320 claim gate a request passes on its way from a device binding to
 * device operations. The device-claim rule of the admitted owner decides what
 * happens here, under every policy: an ordinary owner takes a transient claim
 * for a transient command or a scoped observation. A provider owner takes nothing.
 *
 * `admit` is called once per device binding by the request runtime bindings,
 * which is where per-device deduplication already lives. A command handler has no other way to obtain
 * device operations, so a handler cannot forget any of this. Two daemon-owned
 * recovery paths do bind outside the seam and are the known gap:
 * application-lifecycle-recovery.ts (ordinary intent, daemon shutdown) and
 * durable-capture-runtime-recovery.ts (exact-owner intent read back from a
 * durable envelope).
 */
export type DeviceClaimAdmission = AsyncDisposable &
  Readonly<{
    /** Throws `DEVICE_IN_USE` when a foreign live claim owns the device. */
    admit(device: DeviceInfo, owner: RuntimeOwnerRef): Promise<void>;
  }>;

/**
 * #5129: the trusted parent coverage a `test` suite creator stamps onto an attempt's nested
 * dispatch. The device record must match the parent's live ownership, resolved when the coverage
 * check runs — under the claim lock — never from a snapshot taken earlier.
 */
export type DeviceClaimAttemptParent = AttemptParentCoverage;

export function createDeviceClaimAdmission(params: {
  policy: DeviceClaimPolicy;
  command: string;
  /**
   * The session this request runs in, which is the only session whose own claim
   * covers a `transient-exclusive` command. Sessions of one daemon are separate
   * device owners (#3345), so the request's routed session address — not the
   * daemon's process identity — is what admission compares a held claim against.
   * Addresses are copyable, so session equality alone is not ownership: the
   * covered claim must also record this request's workspace.
   */
  session: string;
  workspace: string;
  /**
   * The caller's raw cwd when the request carried one, or nothing for a caller without a
   * workspace of its own (SDK requests). The covered-claim check compares workspaces;
   * {@link workspace} cannot serve it because its daemon-directory fallback would refuse
   * exactly the SDK requests whose own session claims should cover them.
   */
  callerCwd: string | undefined;
  /**
   * Canonicalizes a workspace to the root session routing hashes into a session address.
   * The claim layer cannot reach routing itself, so the composition root hands over the same
   * function routing uses: comparing raw directories would separate a caller that ran `open`
   * at the checkout root from its own claim recorded against that root.
   */
  resolveScopeRoot: (workspace: string | undefined) => string | undefined;
  stateDir: string;
  /** The verified parent coverage of a test attempt; see {@link DeviceClaimAttemptParent}. */
  attemptParent?: DeviceClaimAttemptParent;
  unleasedLocal?: () => boolean;
  claimConflictError: (device: DeviceInfo, conflict: InspectedDeviceClaim) => AppError;
  env: EnvMap;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  observation?: () => NonNullable<DaemonRequest['internal']>['snapshotObservation'];
}): DeviceClaimAdmission {
  // The caller admits once per device binding, so this only has to remember what
  // it took in order to give it back.
  const acquired: DeviceClaimSessionOwnership[] = [];
  const requestScopeRoot = params.resolveScopeRoot(params.callerCwd);

  /**
   * A scoped observation needs the owner's exact coverage or a claim of its own.
   * Session open and close keep their existing claim lifecycles.
   */
  async function admitOrdinaryOwner(device: DeviceInfo): Promise<void> {
    const observation = params.observation?.();
    if (params.policy !== 'transient-exclusive' && observation === undefined) return;
    observation?.assertCurrent();
    const coverage = observation?.claimCoverage;
    // A replay test attempt (#5129) runs under the claim its suite creator's parent session holds;
    // the record is re-checked against the parent's own ownership in the callback, under the lock.
    const attemptParent = params.attemptParent;
    const result = await acquireTransientDeviceClaim({
      device,
      command: params.command,
      coveredBySessions:
        coverage?.session !== undefined
          ? [coverage.session]
          : attemptParent === undefined
            ? [params.session]
            : [params.session, attemptParent.parentSession],
      coveredClaimIsOwnedByRequest: (claim) => {
        if (observation) {
          observation.assertCurrent();
          return coverage !== undefined && claimMatchesOwnership(claim, coverage.ownership);
        }
        if (
          requestScopeRoot !== undefined &&
          params.resolveScopeRoot(claim.workspace) !== requestScopeRoot
        ) {
          return false;
        }
        if (attemptParent !== undefined && claim.session === attemptParent.parentSession) {
          // The parent's ownership resolves now, under the claim lock: a parent that retired or
          // re-acquired while the request was in flight cannot authorize this coverage.
          const liveOwnership = attemptParent.resolveOwnership();
          return liveOwnership !== undefined && claimMatchesOwnership(claim, liveOwnership);
        }
        return true;
      },
      workspace: params.workspace,
      stateDir: params.stateDir,
      unleasedLocal: params.unleasedLocal?.(),
      env: params.env,
      reconcileOrphanedDeviceClaim: params.reconcileOrphanedDeviceClaim,
    });
    if (result.status === 'acquired') {
      acquired.push(result.ownership);
      observation?.assertCurrent();
      return;
    }
    if (result.status === 'conflict') {
      // A command-scoped claim this request took for this device covers a re-bind of
      // it; the same claim seen by any other request is a live owner.
      const held = result.conflict.claim;
      if (held && acquired.some((ownership) => ownership.ownerToken === held.ownerToken)) return;
      throw params.claimConflictError(device, result.conflict);
    }
  }

  return {
    admit: async (device, owner) => {
      switch (deviceClaimRuleForOwner(owner)) {
        case 'none':
          return;
        case 'ordinary':
          return await admitOrdinaryOwner(device);
      }
    },
    [Symbol.asyncDispose]: async () => {
      for (const ownership of acquired.splice(0)) {
        try {
          await clearDeviceClaim(ownership, params.env);
        } catch (error) {
          emitDiagnostic({
            level: 'error',
            phase: 'transient_device_claim_release_failed',
            data: {
              command: params.command,
              deviceKey: ownership.deviceKey,
              error: error instanceof Error ? error.message : String(error),
            },
          });
          // A live record whose unlink failed would refuse this session's own next
          // command, so it must not stay live: abandoned means "holds it for nobody",
          // which the next acquire supersedes.
          try {
            await abandonDeviceClaim(ownership, params.env);
          } catch (abandonError) {
            emitDiagnostic({
              level: 'error',
              phase: 'transient_device_claim_abandon_failed',
              data: {
                command: params.command,
                deviceKey: ownership.deviceKey,
                error: abandonError instanceof Error ? abandonError.message : String(abandonError),
              },
            });
          }
        }
      }
    },
  };
}
