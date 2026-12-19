import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  createOwnerScopedDeviceClaimReconciler,
  type ClaimRecoveryGatewayFactory,
} from '@agent-device/daemon-contracts/device-claim-recovery';
import type { DaemonPolicy } from '@agent-device/daemon-contracts/daemon-policy-file';
import type { DeviceRuntimeGateway } from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import { resolveCommandDeviceClaimPolicy } from '@agent-device/command-registry/registry';
import * as remoteInput from './remote-host-input-policy.ts';
import { resolveCallerScopeRoot } from '../sessions/session-routing.ts';
import {
  assertMacOsAppBackendMatches,
  readRequestedMacOsAppBackend,
} from '../sessions/request-admission.ts';
import { findSessionDeviceConflict } from '../sessions/open-device-contention-wait.ts';
import type { SessionStore } from '../core/session-store.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import {
  createRequestRuntimeBindings,
  type RequestRuntimeBindings,
} from '../core/request-runtime-binding.ts';
import {
  createDeviceClaimAdmission,
  type DeviceClaimAdmission,
} from '../resources/device/device-claim-admission.ts';
import { assertDaemonPolicyAdmitsDevice } from '../core/daemon-policy.ts';
import type { RequestDispatchLedger } from '../core/request-dispatch-ledger.ts';

/** Builds a request's device claim admission and the runtime bindings that admit each device. */
export function createRequestDeviceAccess(params: {
  env: EnvMap;
  req: DaemonRequest;
  command: string;
  sessionName: string;
  dispatchLedger: RequestDispatchLedger;
  workspace: string;
  callerCwd: string | undefined;
  stateDir: string;
  deviceRuntimeGateway: DeviceRuntimeGateway<PlatformRuntimeOperations>;
  platformRequestScope: PlatformRequestScope;
  daemonPolicy: DaemonPolicy | undefined;
  admitDevicePin: ((device: DeviceInfo) => void) | undefined;
  claimRecoveryGateway: ClaimRecoveryGatewayFactory;
  trackClaimRecoveryDisposal: (disposal: Promise<void>) => void;
  sessionStore: SessionStore;
  snapshotObservation: () => NonNullable<DaemonRequest['internal']>['snapshotObservation'];
  claimConflictError: Parameters<typeof createDeviceClaimAdmission>[0]['claimConflictError'];
  unleasedLocal: () => boolean;
}): {
  claimAdmission: DeviceClaimAdmission;
  runtimeBindings: RequestRuntimeBindings;
} {
  const { deviceRuntimeGateway, platformRequestScope, daemonPolicy } = params;
  const requestedMacOsAppBackend = readRequestedMacOsAppBackend(params.req);
  const claimPolicy = resolveCommandDeviceClaimPolicy(params.command);
  // #5129: the suite creator's parent binding. Resolve the live parent's own claim ownership here;
  // the admission gate re-checks the device record against it under the claim lock.
  const testAttemptParent = params.req.internal?.testAttemptParent;
  const attemptParentOwnership =
    testAttemptParent === undefined
      ? undefined
      : params.sessionStore.resolveCurrent(testAttemptParent)?.deviceClaim;
  const claimAdmission = createDeviceClaimAdmission({
    policy: claimPolicy,
    command: params.command,
    session: params.sessionName,
    workspace: params.workspace,
    callerCwd: params.callerCwd,
    resolveScopeRoot: resolveCallerScopeRoot,
    claimConflictError: params.claimConflictError,
    unleasedLocal: params.unleasedLocal,
    stateDir: params.stateDir,
    env: params.env,
    ...(testAttemptParent !== undefined && attemptParentOwnership !== undefined
      ? {
          attemptParent: {
            parentSession: testAttemptParent.address,
            parentOwnership: attemptParentOwnership,
          },
        }
      : {}),
    observation: params.snapshotObservation,
    reconcileOrphanedDeviceClaim: createOwnerScopedDeviceClaimReconciler({
      scope: platformRequestScope,
      beforeGateway: async (claim) => {
        const { createBoundedClaimRecoveryBeforeGateway } =
          await import('../core/composite-resource-admission.ts');
        return createBoundedClaimRecoveryBeforeGateway(params.req)(claim);
      },
      composeGateway: params.claimRecoveryGateway,
      trackDisposal: params.trackClaimRecoveryDisposal,
    }),
  });
  return {
    claimAdmission,
    runtimeBindings: createRequestRuntimeBindings({
      gateway: deviceRuntimeGateway,
      scope: platformRequestScope,
      dispatchLedger: params.dispatchLedger,
      admitDeviceClaim: claimAdmission.admit,
      admitDevice: remoteInput.withRemoteDeviceAdmission(
        params.req,
        params.admitDevicePin ||
          daemonPolicy ||
          requestedMacOsAppBackend !== undefined ||
          claimPolicy === 'require-owner'
          ? (device) => {
              params.admitDevicePin?.(device);
              if (daemonPolicy) {
                assertDaemonPolicyAdmitsDevice(daemonPolicy, device);
              }
              assertMacOsAppBackendMatches({
                requested: requestedMacOsAppBackend,
                device,
                env: params.env,
                stateDir: params.stateDir,
              });
              const observation = params.snapshotObservation();
              if (observation) observation.assertCurrent();
              if (
                observation === undefined &&
                claimPolicy === 'require-owner' &&
                !params.sessionStore.get(params.sessionName)
              ) {
                const refusal = findSessionDeviceConflict({
                  req: params.req,
                  device,
                  sessionStore: params.sessionStore,
                  sessionName: params.sessionName,
                });
                if (refusal) {
                  throw new AppError(
                    refusal.error.code,
                    refusal.error.message,
                    refusal.error.details,
                  );
                }
              }
            }
          : undefined,
      ),
    }),
  };
}
