import type {
  AndroidEmulatorLaunchIdentity,
  AndroidEmulatorLaunchStopOutcome,
  AndroidEmulatorLaunchStopRequest,
  EnsureReadyInput,
} from '@agent-device/contracts/device-readiness-runtime';
import { ANDROID_EMULATOR_LAUNCH_KEEP_REASONS } from '@agent-device/contracts/device-readiness-runtime';
import type { LaunchedDeviceProcessService } from '@agent-device/contracts/device-boot';
import {
  canonicalLocalDeviceKey,
  deviceClaimIdentity,
  inspectDeviceClaimAcquisition,
  withDeviceClaimLockHeld,
} from '@agent-device/daemon-contracts/device-claims';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { SessionStore } from '../core/session-store.ts';
import { findSessionHoldingDevice } from './open-device-contention-wait.ts';

/** The composed stop of one request's readiness input. */
export type AndroidEmulatorLaunchStop = NonNullable<
  EnsureReadyInput['stopUnownedAndroidEmulatorLaunch']
>;

/**
 * The request-side state the launch stop acts through: where ownership is read from (the session
 * store, this request's session and workspace) and the launched-process port the stop signals with.
 * Every daemon route that can fail a boot composes its stop from these, so the stop is the route's
 * own by construction (#4993).
 */
export type AndroidEmulatorLaunchStopContext = Readonly<{
  sessionStore: SessionStore;
  sessionName: string;
  workspace: string;
  /** This daemon's policy denies `device-shutdown`, so no launch stop may signal anything. */
  deviceShutdownDenied: boolean;
  launchedProcess: LaunchedDeviceProcessService;
}>;

/** The state the ownership answer reads: the device, and this request's place in the session store. */
type DeviceOwnership = Readonly<{
  sessionStore: SessionStore;
  sessionName: string;
  workspace: string;
  device: DeviceInfo;
}>;

/**
 * Composes the one stop a request's failed boot may take of its own launch.
 *
 * The stop is proof before signal: under one hold of the device's claim lock — the lock
 * `acquireDeviceClaim` writes a claim under — it asks whether another session or claim already owns
 * the device and signals the launch only on the answer that nothing does. A lock somebody else holds
 * keeps the launch: a device being claimed right now is not this request's to stop. The policy and
 * the launch identity are settled before the lock, because neither reads the device's state: a
 * denied `device-shutdown` asks nothing of anybody, and a launch the host could not name has no
 * process the stop could prove is its own. An ownership answer that cannot be read keeps the launch
 * (#4764 rule): ownership is settled by whoever can see it, never assumed away.
 */
export function composeAndroidEmulatorLaunchStop(
  context: AndroidEmulatorLaunchStopContext,
): AndroidEmulatorLaunchStop {
  return async ({ pid, device, identity }: AndroidEmulatorLaunchStopRequest) => {
    if (context.deviceShutdownDenied) {
      return reportUnsettledLaunch(pid, device, {
        outcome: 'kept_running',
        reason: ANDROID_EMULATOR_LAUNCH_KEEP_REASONS.daemonPolicyDenied,
      });
    }
    if (!identity) {
      return reportUnsettledLaunch(pid, device, {
        outcome: 'kept_running',
        reason: ANDROID_EMULATOR_LAUNCH_KEEP_REASONS.noProcessIdentity,
      });
    }
    const settled = await withDeviceClaimLockHeld(
      canonicalLocalDeviceKey(deviceClaimIdentity(device)),
      context.sessionStore.host.env,
      async () => await settleUnownedLaunch(context, pid, device, identity),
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
 * lock: the answer that nothing holds the device is the only answer that lets the signal happen, and
 * no other owner can be recorded for the device between the two.
 */
async function settleUnownedLaunch(
  context: AndroidEmulatorLaunchStopContext,
  pid: number,
  device: DeviceInfo,
  identity: AndroidEmulatorLaunchIdentity,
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
  return await stopLaunch(context, pid, device, identity);
}

/**
 * Whether somebody else already holds `device` as far as this request can see: a session published
 * under another address, or a claim whose acquisition this request would refuse.
 */
async function seesDeviceHeldByOther(params: DeviceOwnership): Promise<boolean> {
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
 * Whether the device's claim refuses this request. The answer is the exact decision acquisition
 * makes for this request: the same session and workspace it would claim under answers `held`, an
 * unsettled foreign owner answers `conflict`. A `reconcile` settlement belongs to acquisition itself
 * and keeps nothing here.
 */
export async function claimHeldByAnotherOwner(params: DeviceOwnership): Promise<boolean> {
  const settlements = await inspectDeviceClaimAcquisition({
    device: params.device,
    command: 'open',
    session: params.sessionName,
    workspace: params.workspace,
    stateDir: params.sessionStore.resolveDaemonStateDir(),
    env: params.sessionStore.host.env,
    coveredClaimIsOwnedByRequest: () => false,
  });
  return settlements.some((settlement) => settlement.status === 'conflict');
}

/**
 * Stops the launch through the launched-process port that signals the pid only while the recorded
 * start time still names it. The stop is bounded (TERM, then KILL), which is what makes it safe to
 * hold the device's claim lock across it. A stop that was refused or left the process running
 * answers `not_confirmed`: the caller must assume the launch is running.
 */
async function stopLaunch(
  context: AndroidEmulatorLaunchStopContext,
  pid: number,
  device: DeviceInfo,
  identity: AndroidEmulatorLaunchIdentity,
): Promise<AndroidEmulatorLaunchStopOutcome> {
  let confirmation;
  try {
    confirmation = await context.launchedProcess.stopLaunchedDeviceProcess(device, identity);
  } catch {
    // The host refused the stop itself rather than answering it.
    return reportUnsettledLaunch(pid, device, { outcome: 'not_confirmed' });
  }
  return confirmation === 'stopped'
    ? { outcome: 'stopped' }
    : reportUnsettledLaunch(pid, device, { outcome: 'not_confirmed' });
}

/**
 * The one report for a launch the stop did not confirm gone, so neither a kept launch nor an
 * unconfirmed stop is silent. `outcome` carries the verdict and `reason` names why nothing was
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
