import type {
  AndroidEmulatorLaunchStopOutcome,
  AndroidEmulatorLaunchStopRequest,
  AndroidEmulatorTerminateConfirmation,
  EnsureReadyInput,
} from '@agent-device/contracts/device-readiness-runtime';
import { ANDROID_EMULATOR_LAUNCH_KEEP_REASONS } from '@agent-device/contracts/device-readiness-runtime';
import {
  canonicalLocalDeviceKey,
  deviceClaimIdentity,
  withDeviceClaimLockHeld,
  type DeviceClaim,
} from '@agent-device/daemon-contracts/device-claims';
import { inspectDeviceClaimAdmission } from '@agent-device/daemon-contracts/device-claim-recovery';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { SessionStore } from '../core/session-store.ts';
import { findSessionHoldingDevice } from './open-device-contention-wait.ts';
import { resolveCallerScopeRoot } from './session-routing.ts';

/** The composed stop of one request's readiness input. */
export type AndroidEmulatorLaunchStop = NonNullable<
  EnsureReadyInput['stopUnownedAndroidEmulatorLaunch']
>;

/**
 * The request-side state the launch stop acts through: where ownership is read from (the session
 * store, this request's session, workspace, and command). Every daemon route that can fail a boot
 * composes its stop from these, so the stop is the route's own by construction (#4993).
 */
export type AndroidEmulatorLaunchStopContext = Readonly<
  {
    sessionStore: SessionStore;
    sessionName: string;
    workspace: string;
    /** This request's command, which is the claim decision the ownership answer mirrors. */
    command: string;
    /** This daemon's policy denies `device-shutdown`, so no launch stop may signal anything. */
    deviceShutdownDenied: boolean;
  } & CoveredClaimProof
>;

/** The state the ownership answer reads: the device, and this request's place in the session store. */
type DeviceOwnership = Readonly<{
  sessionStore: SessionStore;
  sessionName: string;
  workspace: string;
  device: DeviceInfo;
}>;

/**
 * The proof a non-open acquisition gives a live claim under this request's session name: the
 * caller's canonical workspace root, mirroring the acquisition path
 * (resources/device/device-claim-admission.ts). An `open` claim needs no such proof — acquisition
 * adopts the request's own session's claim by session, workspace, claim kind, and daemon — so only
 * a non-open stop asks. A claim that proves neither, from another workspace or a copied address
 * (#3345), is not the request's, and the stop reads it as another owner's.
 */
type CoveredClaimProof = Readonly<{
  /** The caller's raw cwd, the identity the implicit session address hashes. */
  callerCwd: string | undefined;
}>;

/**
 * Composes the one stop a request's failed boot may take of its own launch.
 *
 * The stop is proof before signal: under one hold of the device's claim lock — the lock
 * `acquireDeviceClaim` writes a claim under — it asks whether another session or claim already
 * owns the device, and runs the request's bound host stop only on the answer that nothing does.
 * The termination and its proof stay the host's. A denied `device-shutdown` is answered before
 * the lock, asking nothing of anybody; an ownership answer that cannot be read keeps the launch
 * (#4764 rule).
 */
export function composeAndroidEmulatorLaunchStop(
  context: AndroidEmulatorLaunchStopContext,
): AndroidEmulatorLaunchStop {
  return async ({ pid, device, stop }: AndroidEmulatorLaunchStopRequest) => {
    if (context.deviceShutdownDenied) {
      return reportUnsettledLaunch(pid, device, {
        outcome: 'kept_running',
        reason: ANDROID_EMULATOR_LAUNCH_KEEP_REASONS.daemonPolicyDenied,
      });
    }
    const settled = await withDeviceClaimLockHeld(
      canonicalLocalDeviceKey(deviceClaimIdentity(device)),
      context.sessionStore.host.env,
      async () => await settleUnownedLaunch(context, pid, device, stop),
    );
    // A claim is being written for this device right now, which is the same answer a claim that
    // refuses this request gives: the launch belongs to whoever that claim is for.
    if (settled.status === 'conflict') {
      return reportUnsettledLaunch(pid, device, {
        outcome: 'kept_running',
        reason: ANDROID_EMULATOR_LAUNCH_KEEP_REASONS.deviceInUse,
      });
    }
    return settled.result;
  };
}

/**
 * The one ownership question and the one stop, as a single bounded task under the device's claim
 * lock: the answer that nothing holds the device is the only answer that lets the stop run, and no
 * other owner can be recorded for the device between the two. The stop's own answer is the host's
 * proof: only `stopped` from the host reports `stopped` here.
 */
async function settleUnownedLaunch(
  context: AndroidEmulatorLaunchStopContext,
  pid: number,
  device: DeviceInfo,
  stop: () => Promise<AndroidEmulatorTerminateConfirmation>,
): Promise<AndroidEmulatorLaunchStopOutcome> {
  let held: boolean;
  try {
    held = await seesDeviceHeldByOther({ ...context, device });
  } catch (error) {
    return reportUnsettledLaunch(
      pid,
      device,
      {
        outcome: 'kept_running',
        reason: ANDROID_EMULATOR_LAUNCH_KEEP_REASONS.ownershipUnanswered,
      },
      error,
    );
  }
  if (held) {
    return reportUnsettledLaunch(pid, device, {
      outcome: 'kept_running',
      reason: ANDROID_EMULATOR_LAUNCH_KEEP_REASONS.deviceInUse,
    });
  }
  let confirmation: AndroidEmulatorTerminateConfirmation | undefined;
  let failure: unknown;
  try {
    confirmation = await stop();
  } catch (error) {
    // The host refused the stop itself rather than answering it; the reason rides the report.
    failure = error;
  }
  if (confirmation !== 'stopped') {
    return reportUnsettledLaunch(pid, device, { outcome: 'not_confirmed' }, failure);
  }
  return { outcome: 'stopped' };
}

/**
 * Whether somebody else already holds `device` as far as this request can see: a session published
 * under another address, or a claim whose acquisition this request would refuse.
 */
async function seesDeviceHeldByOther(
  params: DeviceOwnership & Readonly<{ command: string }> & CoveredClaimProof,
): Promise<boolean> {
  return holdsDeviceInAnotherSession(params) || (await claimHeldByAnotherOwner(params));
}

/**
 * The other session holding this request's device address, or nothing: a session published under
 * another address holds the device, and this request's own session holding it is not another owner.
 */
export function holdsDeviceInAnotherSession(params: DeviceOwnership): boolean {
  return (
    findSessionHoldingDevice(params.sessionStore, params.device.id, params.sessionName) !==
    undefined
  );
}

/**
 * Whether the device's claim refuses this request, answered by the acquisition path's own
 * side-effect-free decision for this request's command, session, workspace, and covered-claim
 * proof: a claim whose recovery is retained refuses exactly as acquisition refuses it, and a claim
 * the request adopts instead of refusing is the acquisition path's own decision — an `open`
 * adopts its own session's claim by session, workspace, claim kind, and daemon, and a non-open
 * adopts it by the caller's canonical workspace root. An ownership answer that cannot be read is
 * an exception, and the caller keeps the launch.
 */
export async function claimHeldByAnotherOwner(
  params: DeviceOwnership & Readonly<{ command: string }> & Partial<CoveredClaimProof>,
): Promise<boolean> {
  const admission = await inspectDeviceClaimAdmission({
    device: params.device,
    command: params.command,
    session: params.sessionName,
    workspace: params.workspace,
    stateDir: params.sessionStore.resolveDaemonStateDir(),
    env: params.sessionStore.host.env,
    coveredClaimIsOwnedByRequest: coveredClaimIsOwnedByRequest(params),
  });
  return admission.status === 'refused';
}

/**
 * The covered-claim answer a non-open acquisition gives (resources/device/device-claim-admission.ts):
 * the caller's canonical workspace root proves a live claim under this request's session, and a
 * caller without a workspace of its own — an SDK request — covers what its own session claims,
 * exactly as acquisition does. The session name alone proves nothing: it is copyable (#3345), and
 * a claim from another workspace answers `false`, which the stop reads as another owner's. A claim
 * this answer covers under this request's own session name and workspace is that session's own:
 * the session execution lock serializes the session's requests, so a concurrent `open` on the same
 * address is the same owner working, not a rival — one owner per session address. An `open` command
 * never asks this: acquisition adopts an `open` claim by session, workspace, claim kind, and
 * daemon, without reading the claim's ownership.
 */
function coveredClaimIsOwnedByRequest(
  params: Partial<CoveredClaimProof>,
): (claim: DeviceClaim) => boolean {
  const requestScopeRoot = resolveCallerScopeRoot(params.callerCwd);
  return (claim) =>
    requestScopeRoot === undefined || resolveCallerScopeRoot(claim.workspace) === requestScopeRoot;
}

/**
 * The one report for a launch the stop did not confirm stopped, so neither a kept launch nor a
 * refused stop is silent. `outcome` carries the verdict and `reason` names why nothing was
 * signalled or what the stop could not settle; a failed ownership read rides beside it as `error`,
 * never inside the reason.
 */
function reportUnsettledLaunch(
  pid: number,
  device: DeviceInfo,
  outcome: AndroidEmulatorLaunchStopOutcome,
  failure?: unknown,
): AndroidEmulatorLaunchStopOutcome {
  emitDiagnostic({
    level: 'warn',
    phase: 'android_emulator_launch_stop',
    data: {
      pid,
      device: device.id,
      ...outcome,
      ...(failure === undefined
        ? {}
        : { error: failure instanceof Error ? failure.message : String(failure) }),
    },
  });
  return outcome;
}
