import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { isRequestCanceledError, normalizeError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { withKeyedLock } from '@agent-device/kernel/keyed-lock';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  acquireDeviceClaim,
  clearDeviceClaim,
  type DeviceClaimReconciler,
  type DeviceClaimSessionOwnership,
} from '@agent-device/daemon-contracts/device-claims';
import { requestCwd } from '../core/context.ts';
import { isActiveProviderDevice } from '../core/provider-device-admission.ts';
import { resolveSessionDevice } from '../core/snapshot-session.ts';
import { SessionCoordinator } from '../core/session-store.ts';
import type { SessionRef } from '../core/session-state.ts';
import type { SnapshotRuntimeRouteParams } from '../core/snapshot-runtime-binding.ts';
import { buildDeviceClaimConflictError } from '../resources/device/device-claim-conflict.ts';
import { findSessionDeviceConflict } from './open-device-contention-wait.ts';
import { claimOwnerVisible, isUnleasedLocalClaimRequest } from './session-routing.ts';
import {
  firstSessionOpenLockKey,
  firstSessionOpenLocks,
} from './session-lifecycle/internal/session-open.ts';
import { renewOpenSessionClaim } from './session-lifecycle/internal/session-open-execution.ts';
import { requireOpenSessionAdmission } from './session-lifecycle/internal/session-open-state.ts';
import { dispatchSnapshotViaRuntime } from './snapshot-runtime.ts';

export type SnapshotAttachOwnership = Readonly<{
  host: HostEnvironment;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
}>;

export type SnapshotFirstAttachParams = SnapshotRuntimeRouteParams &
  Readonly<{ attachOwnership?: SnapshotAttachOwnership }>;

type OwnedAttachParams = SnapshotRuntimeRouteParams &
  Readonly<{ attachOwnership: SnapshotAttachOwnership }>;

type AttachTarget = Readonly<{ ref: SessionRef | undefined; device: DeviceInfo }>;

type AttachAttempt =
  | Readonly<{ kind: 'attached'; response: DaemonResponse }>
  | Readonly<{ kind: 'refused'; response: DaemonResponse }>
  | Readonly<{ kind: 'not-attached' }>;

/**
 * A direct `snapshot` with no bound app on a local iOS simulator (#5483). When exactly one app runs
 * and the host bridge proves it owns the screen for the whole read, the session binds it with
 * `attached` provenance and returns the snapshot. Otherwise the snapshot refuses exactly as before.
 * Nothing here launches, activates, relaunches, terminates or boots.
 */
export async function dispatchSnapshotWithFirstAttach(
  params: SnapshotFirstAttachParams,
): Promise<DaemonResponse> {
  const { attachOwnership, ...routeParams } = params;
  const target = attachOwnership ? await resolveAttachTarget(routeParams) : undefined;
  if (attachOwnership && target) {
    const attempt = await attemptAttach({ ...routeParams, attachOwnership }, target);
    if (attempt.kind !== 'not-attached') return attempt.response;
  }
  return await dispatchSnapshotViaRuntime(routeParams);
}

/** The session and device of an eligible request, or undefined. Reads only. */
async function resolveAttachTarget(
  params: SnapshotRuntimeRouteParams,
): Promise<AttachTarget | undefined> {
  const { req, sessionStore, sessionName } = params;
  if (req.command !== 'snapshot' || params.sessionRef || params.attach) return undefined;
  if (req.internal?.snapshotObservation || req.internal?.observationOnly === true) return undefined;
  const flags = req.flags ?? {};
  // An observe-only or custom-actions read has its own plan, and a ref scope needs a prior snapshot.
  if (flags.snapshotObserveOnly === true || flags.snapshotCustomActions === true) return undefined;
  if (flags.snapshotScope?.trim().startsWith('@')) return undefined;
  // A leased, tenant or network caller is remote execution: the attach is local-only.
  if (!isUnleasedLocalClaimRequest(req)) return undefined;
  const { ref, session, device } = await resolveSessionDevice(sessionStore, sessionName, req);
  if (session && (session.appBundleId !== undefined || (session.surface ?? 'app') !== 'app')) {
    return undefined;
  }
  return isEligibleAttachDevice(device) ? { ref, device } : undefined;
}

function isEligibleAttachDevice(device: DeviceInfo): boolean {
  return (
    isHandheldAppleSimulator(device) && device.booted === true && !isActiveProviderDevice(device)
  );
}

/**
 * Takes open's ownership of the device first, then runs the proven foreground-owner capture. A claim
 * this attempt created is released unless the published session holds it.
 */
async function attemptAttach(
  params: OwnedAttachParams,
  target: AttachTarget,
): Promise<AttachAttempt> {
  const { req, sessionStore, sessionName } = params;
  await req.internal?.retainDeviceExecutionLock?.(target.device.id);
  return await withKeyedLock(
    firstSessionOpenLocks(sessionStore),
    firstSessionOpenLockKey(target.device),
    async () => {
      // Under the lock, the session must still be the one eligibility saw, and still app-less.
      const ref = sessionStore.lookup(sessionName);
      const session = ref ? sessionStore.requireCurrent(ref) : undefined;
      if ((ref === undefined) !== (target.ref === undefined)) return { kind: 'not-attached' };
      if (session?.appBundleId !== undefined) return { kind: 'not-attached' };
      const ownership = await takeAttachOwnership(params, target.device, ref);
      if (ownership.kind === 'refused') return ownership;
      // Only the claim this attempt created is released; the bridge-only read started no runner.
      const release = async () => {
        if (ownership.created) {
          await clearDeviceClaim(ownership.created, params.attachOwnership.host.env);
        }
      };
      try {
        const { attachOwnership: _ownership, ...routeParams } = params;
        const response = await dispatchSnapshotViaRuntime({
          ...routeParams,
          ...(ref ? { sessionRef: ref } : {}),
          attach: ownership.created ? { deviceClaim: ownership.created } : {},
        });
        if (response.ok) return { kind: 'attached', response };
        emitAttachRefused(target.device, response.error.details);
      } catch (error) {
        if (isRequestCanceledError(error)) {
          await release();
          throw error;
        }
        emitAttachRefused(target.device, normalizeError(error).details);
      }
      await release();
      return { kind: 'not-attached' };
    },
  );
}

type AttachOwnership =
  | Readonly<{ kind: 'owned'; created?: DeviceClaimSessionOwnership }>
  | Readonly<{ kind: 'refused'; response: DaemonResponse }>;

/**
 * Open's admission for this device: an existing app-less session renews its claim; a new session
 * passes the session admission, the in-daemon device check and the cross-daemon claim.
 */
async function takeAttachOwnership(
  params: OwnedAttachParams,
  device: DeviceInfo,
  ref: SessionRef | undefined,
): Promise<AttachOwnership> {
  const { req, sessionStore, sessionName } = params;
  const canNameOwner = (owner: Parameters<typeof claimOwnerVisible>[2]) =>
    claimOwnerVisible(req, sessionStore, owner);
  if (ref) {
    requireOpenSessionAdmission(req, sessionStore, ref);
    const lost = await renewOpenSessionClaim(
      device,
      sessionStore.requireCurrent(ref).deviceClaim,
      params.attachOwnership.host.env,
      canNameOwner,
    );
    return lost ? { kind: 'refused', response: lost } : { kind: 'owned' };
  }
  new SessionCoordinator(sessionStore).reserve(req, sessionName);
  const conflict = findSessionDeviceConflict({ req, device, sessionStore });
  if (conflict) return { kind: 'refused', response: conflict };
  const claim = await acquireDeviceClaim({
    device,
    session: sessionName,
    workspace: requestCwd(req, params.attachOwnership.host),
    stateDir: sessionStore.resolveDaemonStateDir(),
    unleasedLocal: true,
    env: params.attachOwnership.host.env,
    reconcileOrphanedDeviceClaim: params.attachOwnership.reconcileOrphanedDeviceClaim,
    observeDeviceBoot: params.platformServices.deviceBootObservation,
  });
  if (claim.status === 'conflict') {
    return {
      kind: 'refused',
      response: buildDeviceClaimConflictError(device, claim.conflict, canNameOwner),
    };
  }
  return { kind: 'owned', created: claim.ownership };
}

function emitAttachRefused(device: DeviceInfo, details: Record<string, unknown> | undefined): void {
  const { reason, cause } = details ?? {};
  emitDiagnostic({
    level: 'debug',
    phase: 'ios_snapshot_first_attach_refused',
    data: {
      deviceId: device.id,
      ...(typeof reason === 'string' ? { reason } : {}),
      ...(typeof cause === 'string' ? { cause } : {}),
    },
  });
}
