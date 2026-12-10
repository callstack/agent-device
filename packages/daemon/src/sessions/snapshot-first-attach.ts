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
import type { SessionRef, SessionState } from '../core/session-state.ts';
import {
  iosAppSessionRequiredResponse,
  type SnapshotFirstAttach,
  type SnapshotRuntimeRouteParams,
} from '../core/snapshot-runtime-binding.ts';
import { buildDeviceClaimConflictError } from '../resources/device/device-claim-conflict.ts';
import { findSessionDeviceConflict } from './open-device-contention-wait.ts';
import { claimOwnerVisible, isUnleasedLocalClaimRequest } from './session-routing.ts';
import {
  firstSessionOpenLockKey,
  firstSessionOpenLocks,
} from './session-lifecycle/internal/session-open-locks.ts';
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

/** The session and device an eligible request named, pinned for the whole attempt. */
type AttachTarget = Readonly<{ ref: SessionRef | undefined; device: DeviceInfo }>;

/**
 * A direct `snapshot` with no bound app on a local iOS simulator (#5483). When exactly one installed
 * app maps to the foreground owner's pid, and the host bridge proves that app owns the whole screen
 * for the entire read, the session binds it with `attached` provenance and returns the snapshot.
 * Every other outcome is the app-session refusal for the pinned device. Nothing here launches,
 * activates, relaunches, terminates or boots.
 */
export async function dispatchSnapshotWithFirstAttach(
  params: SnapshotFirstAttachParams,
): Promise<DaemonResponse> {
  const { attachOwnership, ...routeParams } = params;
  const target = attachOwnership ? await resolveAttachTarget(routeParams) : undefined;
  if (!attachOwnership || !target) return await dispatchSnapshotViaRuntime(routeParams);
  return await attemptAttach({ ...routeParams, attachOwnership }, target);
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
  if (session && !isAppLessAppSession(session)) return undefined;
  return isEligibleAttachDevice(device) ? { ref, device } : undefined;
}

function isAppLessAppSession(session: SessionState): boolean {
  return session.appBundleId === undefined && (session.surface ?? 'app') === 'app';
}

/** A booted local iPhone or iPad simulator, read from the device record and never probed by booting. */
function isEligibleAttachDevice(device: DeviceInfo): boolean {
  return (
    isHandheldAppleSimulator(device) && device.booted === true && !isActiveProviderDevice(device)
  );
}

/**
 * Takes open's ownership of the pinned device first, then runs the proven foreground-owner capture
 * on exactly that device and session. A claim this attempt acquired is released unless the
 * snapshot's publication committed it to the session.
 */
async function attemptAttach(
  params: OwnedAttachParams,
  target: AttachTarget,
): Promise<DaemonResponse> {
  const { req, sessionStore } = params;
  const refusal = async () =>
    await iosAppSessionRequiredResponse({
      command: 'snapshot',
      device: target.device,
      sessionAddress: target.ref?.address,
      platformServices: params.platformServices,
    });
  await req.internal?.retainDeviceExecutionLock?.(target.device.id);
  return await withKeyedLock(
    firstSessionOpenLocks(sessionStore),
    firstSessionOpenLockKey(target.device),
    async () => {
      if (!pinnedTargetStillEligible(params, target)) return await refusal();
      const ownership = await takeAttachOwnership(params, target);
      if (ownership.kind === 'refused') return ownership.response;
      const attach: SnapshotFirstAttach = {
        device: target.device,
        ref: target.ref,
        ...(ownership.created ? { deviceClaim: ownership.created } : {}),
        outcome: { committed: false },
      };
      const releaseUncommittedClaim = async () => {
        if (ownership.created && !attach.outcome.committed) {
          await clearDeviceClaim(ownership.created, params.attachOwnership.host.env);
        }
      };
      try {
        const { attachOwnership: _ownership, ...routeParams } = params;
        const response = await dispatchSnapshotViaRuntime({ ...routeParams, attach });
        if (response.ok) return response;
        emitAttachRefused(target.device, response.error.details);
      } catch (error) {
        await releaseUncommittedClaim();
        if (isRequestCanceledError(error) || attach.outcome.committed) throw error;
        emitAttachRefused(target.device, normalizeError(error).details);
        return await refusal();
      }
      await releaseUncommittedClaim();
      return await refusal();
    },
  );
}

/**
 * Under the open lock, the pinned target is still what eligibility saw: the same session lifetime
 * (or still no session), still app-less, on the same eligible device.
 */
function pinnedTargetStillEligible(params: OwnedAttachParams, target: AttachTarget): boolean {
  const { req, sessionStore, sessionName } = params;
  try {
    if (!target.ref) {
      new SessionCoordinator(sessionStore).reserve(req, sessionName);
      return true;
    }
    requireOpenSessionAdmission(req, sessionStore, target.ref);
  } catch (error) {
    if (isRequestCanceledError(error)) throw error;
    return false;
  }
  const current = sessionStore.refresh(target.ref).session;
  return (
    isAppLessAppSession(current) &&
    current.device.id === target.device.id &&
    isEligibleAttachDevice(current.device)
  );
}

type AttachOwnership =
  | Readonly<{ kind: 'owned'; created?: DeviceClaimSessionOwnership }>
  | Readonly<{ kind: 'refused'; response: DaemonResponse }>;

/**
 * Open's ownership of the device: a session that already holds a claim renews it, and any other
 * attach passes the in-daemon device check and acquires the cross-daemon claim, which the commit
 * then stores on the session.
 */
async function takeAttachOwnership(
  params: OwnedAttachParams,
  target: AttachTarget,
): Promise<AttachOwnership> {
  const { req, sessionStore, sessionName } = params;
  const { device } = target;
  const canNameOwner = (owner: Parameters<typeof claimOwnerVisible>[2]) =>
    claimOwnerVisible(req, sessionStore, owner);
  const heldClaim = target.ref && sessionStore.refresh(target.ref).session.deviceClaim;
  if (heldClaim) {
    const lost = await renewOpenSessionClaim(
      device,
      heldClaim,
      params.attachOwnership.host.env,
      canNameOwner,
    );
    return lost ? { kind: 'refused', response: lost } : { kind: 'owned' };
  }
  const conflict = findSessionDeviceConflict({
    req,
    device,
    sessionStore,
    ...(target.ref ? { sessionName } : {}),
  });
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
  const proofFailure = details?.proofFailure;
  emitDiagnostic({
    level: 'debug',
    phase: 'ios_snapshot_first_attach_refused',
    data: {
      deviceId: device.id,
      ...(typeof proofFailure === 'string' ? { proofFailure } : {}),
    },
  });
}
