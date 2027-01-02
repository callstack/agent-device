import type { LeaseRegistry } from '../../../resources/lease-registry.ts';
import {
  inspectSessionLeaseRetainedOnClose,
  verifiedParentNamesSessionApp,
  type ParentLeaseHold,
} from '../../lease-lifecycle.ts';
import type { CloseApplicationFinalizationResult } from '@agent-device/contracts/application-lifecycle-runtime';
import type { TargetShutdownResult } from '@agent-device/contracts/device';
import {
  CLOSE_BOOT_OWNER_UNVERIFIED_REASONS,
  type LaunchedDeviceProcessService,
  type LaunchedProcessCheck,
} from '@agent-device/contracts/device-boot';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { renewDeviceClaim } from '@agent-device/daemon-contracts/device-claims';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { OrdinaryCloseScript } from './session-close-script.ts';
import type { SessionRef, SessionState } from '../../../core/session-state.ts';
import { ownsBootStop, SessionStore } from '../../../core/session-store.ts';
import { cleanupRetainedMaterializedPathsForSession } from '../../materialized-path-registry.ts';
import { isWebSession } from '../../web-session-names.ts';
import {
  reportSessionCleanupFailures,
  runIsolatedSessionCleanup,
  sessionResourceStopSteps,
  type SessionCleanupFailure,
} from '../../session-teardown.ts';
import type { PlatformResourceCleanup } from '../../../core/platform-resource-cleanup.ts';
import { requiresRuntimeHintsClear, runtimeHintsClearInput } from '../../session-runtime.ts';
import type { CloseRuntime } from './session-close-runtime-admission.ts';

export type PlatformCloseDecision =
  | Readonly<{ action: 'close'; positionals: string[] }>
  | Readonly<{ action: 'keep'; reason: 'keep-app' | 'attached' | 'parent-names-app' | 'none' }>;

/**
 * The one decision for whether a close stops or keeps the app, and why. A close without an app
 * closes the session app, the way `close <app>` does (#4684). A web session always dispatches,
 * with no app. A native session that never opened an app has nothing to close.
 */
export function decidePlatformClose(
  req: DaemonRequest,
  session: SessionState,
  parentNamesSessionApp: boolean,
): PlatformCloseDecision {
  if (req.positionals && req.positionals.length > 0) {
    return { action: 'close', positionals: req.positionals };
  }
  if (req.flags?.keepApp) return { action: 'keep', reason: 'keep-app' };
  if (isWebSession(session)) return { action: 'close', positionals: [] };
  // An attached app was running before the session bound it, so a bare close leaves it running.
  if (session.appProvenance === 'attached') return { action: 'keep', reason: 'attached' };
  // #5774: a verified live parent on this device still names this session's app, so a bare close
  // leaves it running for the parent's record, the way an attached app stays running.
  if (parentNamesSessionApp) return { action: 'keep', reason: 'parent-names-app' };
  return session.appBundleId
    ? { action: 'close', positionals: [session.appBundleId] }
    : { action: 'keep', reason: 'none' };
}

export type PlatformCloseDispatcher = (params: {
  req: DaemonRequest;
  session: SessionState;
  logPath: string;
  lifecycle: CloseRuntime;
  platformClose: PlatformCloseDecision;
}) => Promise<unknown>;

/**
 * #4162/#4585/#4791: why a plain close did not request the implicit stop — the policy denies
 * `device-shutdown`, the device claim could not be verified, `--keep-app` keeps the app and device
 * running, the launched process is gone or cannot be verified, or the platform said its own boot
 * step never booted the device. Absence means the stop was requested or never owed; the close
 * itself succeeded in every case.
 */
export type ImplicitShutdownWithheldReason =
  | 'denied-by-policy'
  | 'claim-lost'
  | 'keep-app'
  | (typeof CLOSE_BOOT_OWNER_UNVERIFIED_REASONS)['bootOwnerUnverified']['reason']
  | 'launched-process-gone'
  | 'launched-process-unverified';

/** The stop one close owes its device, and the reason it reports when it owes none. */
type CloseDeviceStopDecision = Readonly<{
  shutdownRequested: boolean;
  implicitShutdownWithheld?: ImplicitShutdownWithheldReason;
}>;

export type SessionCloseTeardownResult = Readonly<{
  platformCloseError: unknown;
  retainExecutionHost: boolean;
  saveScriptOutcome: OrdinaryCloseScript;
  shutdownResult?: TargetShutdownResult;
  shutdownPrepared: boolean;
  /**
   * #4807: the stop was asked for, on either the implicit or the explicit `--shutdown` path, but the
   * process this session launched was still running when the confirmation budget ended and the pid
   * stop could not confirm its exit.
   */
  shutdownStopUnconfirmed: boolean;
}> &
  Omit<CloseDeviceStopDecision, 'shutdownRequested'>;

/**
 * #4162: plain close stops a local virtual device this session's own open booted. The boot fact
 * only ever comes from local selection, and the local-family check keeps it off provider paths,
 * which release through their lease instead. A policy that denies `device-shutdown` keeps this
 * close's own stop from ever being asked: the refusal is decided before the call, so the runner
 * retention a kept-running device earns is not spent on a stop that can never happen.
 *
 * #4585: the stop this session owes is owed to the launch its own open caused, not to whatever
 * answers the device address now. This decides only whether a stop is owed. The process behind the
 * launch is checked once, later, right before the stop is asked for (`runSessionCloseTeardown`),
 * so platform close and hint cleanup cannot open a window in which a replacement takes the serial.
 * An explicit `--shutdown` commands the stop whatever the process says, and a lost claim or a
 * policy refusal has already decided it without reaching the host.
 */
async function decideDeviceStopOnClose(params: {
  env: EnvMap;
  explicitShutdown: boolean;
  keepApp: boolean;
  session: SessionState;
  localFamily: boolean;
  deviceShutdownDenied: boolean;
}): Promise<CloseDeviceStopDecision> {
  const { session } = params;
  // #4791: the open recorded a boot the platform later said it did not perform, so there is no stop
  // for this close to owe. The device is somebody else's boot and stays as it is.
  if (!params.explicitShutdown && session.bootOwnership === 'disproved' && params.localFamily) {
    return {
      shutdownRequested: false,
      implicitShutdownWithheld: CLOSE_BOOT_OWNER_UNVERIFIED_REASONS.bootOwnerUnverified.reason,
    };
  }
  if (params.explicitShutdown || !ownsBootStop(session.bootOwnership) || !params.localFamily) {
    return { shutdownRequested: params.explicitShutdown };
  }
  if (params.keepApp) {
    return { shutdownRequested: false, implicitShutdownWithheld: 'keep-app' };
  }
  const claimRenewal = await renewDeviceClaim(session.deviceClaim, params.env);
  if (claimRenewal.status === 'lost') {
    return { shutdownRequested: false, implicitShutdownWithheld: 'claim-lost' };
  }
  if (params.deviceShutdownDenied) {
    return { shutdownRequested: false, implicitShutdownWithheld: 'denied-by-policy' };
  }
  return { shutdownRequested: true };
}

/**
 * Whether the process that launched this session's device still runs it. The owner answers
 * `not-applicable` for a device whose family launches no host process, so this never learns which
 * families have one, and it passes the recorded identity through as recorded — including its absence,
 * which is the answer a launch that recorded nothing gets.
 */
async function checkLaunchedProcessOwnership(
  session: SessionState,
  launchedProcess: LaunchedDeviceProcessService,
): Promise<LaunchedProcessCheck> {
  const identity = session.androidLaunchIdentity;
  const check = await launchedProcess.checkLaunchedProcess(session.device, identity);
  if (check === 'changed' || check === 'unverified')
    emitLaunchedProcessMiss(
      identity ? `process-check-${check}` : 'open-recorded-no-process',
      identity ? { pid: identity.pid } : {},
    );
  return check;
}

/**
 * Step 3 of a stop this close asked for: the platform asked its device to shut down, so confirm the
 * process this session launched actually left. Both the implicit stop and an explicit `--shutdown`
 * come through here. A launch that recorded no process has nothing to confirm, and the owner refuses
 * to signal a process that no longer carries the recorded start time.
 */
async function confirmLaunchedProcessStopped(
  session: SessionState,
  launchedProcess: LaunchedDeviceProcessService,
): Promise<boolean> {
  const identity = session.androidLaunchIdentity;
  if (!identity) return false;
  if (
    (await launchedProcess.confirmLaunchedProcessStopped(session.device, identity)) !==
    'unconfirmed'
  )
    return false;
  emitLaunchedProcessMiss('launched-process-stop-unconfirmed', { pid: identity.pid });
  return true;
}

/**
 * The one diagnostic for a session whose close could not settle the state of the process its own
 * `open` launched. `step` names the step that decided it, which is the only thing that separates the
 * cases the caller reports with the same warning.
 */
function emitLaunchedProcessMiss(step: string, data: Record<string, unknown> = {}): void {
  emitDiagnostic({
    level: 'warn',
    phase: 'launch_process_identity_miss',
    data: { step, ...data },
  });
}

/** Runs owned resources, native close, native hint cleanup, and final lifecycle disposal. */
export async function runSessionCloseTeardown(params: {
  env: EnvMap;
  req: DaemonRequest;
  ref: SessionRef;
  logPath: string;
  sessionStore: SessionStore;
  leaseRegistry: LeaseRegistry;
  lifecycle: CloseRuntime;
  cleanupFailures: SessionCleanupFailure[];
  repairArmed: boolean;
  dispatchTargetedPlatformClose: PlatformCloseDispatcher;
  finalizeOrdinaryCloseScript(input: {
    req: DaemonRequest;
    ref: SessionRef;
    sessionStore: SessionStore;
    platformCloseError: unknown;
  }): OrdinaryCloseScript;
  platformResourceCleanup: PlatformResourceCleanup;
  deviceShutdownDenied?: boolean;
  /** #5129: the parent lease hold computed once for this close. */
  parentLeaseHold: ParentLeaseHold;
  /** The host process this session's `open` launched, as the root-composed owner answers for it. */
  launchedProcess: LaunchedDeviceProcessService;
}): Promise<SessionCloseTeardownResult> {
  const {
    req,
    ref,
    logPath,
    sessionStore,
    lifecycle,
    cleanupFailures,
    repairArmed,
    dispatchTargetedPlatformClose,
    finalizeOrdinaryCloseScript,
  } = params;
  const { address: sessionName } = ref;
  let session = sessionStore.requireCurrent(ref);
  const attemptCleanup = async <Result>(
    step: string,
    run: () => Promise<Result>,
  ): Promise<Result | undefined> => {
    try {
      return await run();
    } catch (error) {
      cleanupFailures.push({ step, error });
      return undefined;
    }
  };
  // #4162 + #4585: what this close owes the device, and which reason it reports when it owes nothing.
  const deviceStop = await decideDeviceStopOnClose({
    env: params.env,
    explicitShutdown: req.flags?.shutdown === true,
    keepApp: req.flags?.keepApp === true,
    session,
    localFamily: lifecycle.owner.kind === 'local-family',
    deviceShutdownDenied: params.deviceShutdownDenied === true,
  });
  const { shutdownRequested, implicitShutdownWithheld: withheldByDecision } = deviceStop;
  // #5129: the parent lease hold computed once for this close: the lease truthfully survives
  // unless the verified same-lease parent withholds this close's release, and retention is
  // vetoed when the parent holds a different device — that device's runner settles with the
  // session even when the policy would retain it.
  const leaseWillEnd =
    Boolean(session.lease) &&
    params.parentLeaseHold === 'none' &&
    !(await attemptCleanup('lease_retention', async () =>
      inspectSessionLeaseRetainedOnClose({ session, leaseRegistry: params.leaseRegistry }),
    ));
  const retainExecutionHost =
    params.platformResourceCleanup.retainExecutionHostAfterClose({
      device: session.device,
      shutdownRequested,
      hasScreenRecording: Boolean(session.screenRecording),
      leaseWillEnd,
    }) && params.parentLeaseHold !== 'other-device';
  const configuredRuntimeHints = sessionStore.getRuntimeHints(sessionName);
  const resourceStops = sessionResourceStopSteps({
    ref,
    sessionStore,
    platformCleanup: params.platformResourceCleanup,
    appLog: 'run',
  });
  cleanupFailures.push(...(await runIsolatedSessionCleanup(resourceStops)));
  session = sessionStore.requireCurrent(ref);
  // #5774: the hold resolves here, against the record the resource stops above re-read —
  // not from an earlier read of the close.
  const parentNamesSessionApp = verifiedParentNamesSessionApp({ req, ref, session, sessionStore });
  const platformClose = decidePlatformClose(req, session, parentNamesSessionApp);
  const platformCloseError = repairArmed
    ? undefined
    : await dispatchTargetedPlatformClose({
        req,
        session,
        logPath,
        lifecycle,
        platformClose,
      });
  const runtimeHintsClear = runtimeHintsClearInput(configuredRuntimeHints, session.appBundleId);
  if ('clearRuntimeHints' in lifecycle.operations && requiresRuntimeHintsClear(runtimeHintsClear)) {
    const { clearRuntimeHints } = lifecycle.operations;
    await attemptCleanup('runtime_hints', () =>
      clearRuntimeHints({ ...runtimeHintsClear, endingSession: true }),
    );
  }
  // #4585: the one ownership read, after every other close step and right before the stop is asked
  // for. A replacement that took the serial during platform close or hint cleanup is seen here.
  // Residual window: the Android stop restores the test IME and waits up to 2.5 s for its flush
  // before `adb emu kill`, so a replacement that takes the serial inside that wait is not seen.
  const implicitStop = shutdownRequested && req.flags?.shutdown !== true;
  const launchedProcess = implicitStop
    ? await checkLaunchedProcessOwnership(session, params.launchedProcess)
    : 'not-applicable';
  const implicitShutdownWithheld =
    withheldByDecision ??
    (launchedProcess === 'changed'
      ? 'launched-process-gone'
      : launchedProcess === 'unverified'
        ? 'launched-process-unverified'
        : undefined);
  const stopOwed = shutdownRequested && implicitShutdownWithheld === undefined;
  const finalization = await attemptCleanup(
    'application_lifecycle',
    async (): Promise<CloseApplicationFinalizationResult> =>
      (await lifecycle.operations.finalizeApplicationClose({
        appBundleId: session.appBundleId,
        surface: session.surface ?? 'app',
        retainRunner: retainExecutionHost,
        stateDir: sessionStore.resolveDaemonStateDir(),
        shutdownTarget: stopOwed && lifecycle.owner.kind === 'local-family',
        keepsApp:
          platformClose.action === 'keep'
            ? platformClose.reason === 'keep-app' || platformClose.reason === 'parent-names-app'
            : platformCloseError !== undefined && Boolean(req.positionals?.length),
      })) ?? {},
  );
  // The platform has asked the emulator it owns to shut down; this is where this session checks the
  // process it launched actually left, because `adb emu kill` answers for the guest, not for the
  // host process. #4807: an explicit `--shutdown` earns the same confirmation as the implicit stop,
  // without the ownership read above — the user commanded the stop, so what the recorded process
  // says cannot gate it. A `--shutdown` on a session that recorded no process (a prebooted device
  // this daemon never launched) has no process to confirm, so nothing is asked of the owner and no
  // exit is claimed for a launch this session did not cause.
  const stopUnconfirmed = stopOwed
    ? await confirmLaunchedProcessStopped(session, params.launchedProcess)
    : false;
  const saveScriptOutcome = repairArmed
    ? {}
    : finalizeOrdinaryCloseScript({ req, ref, sessionStore, platformCloseError });
  await attemptCleanup('materialized_paths', () =>
    cleanupRetainedMaterializedPathsForSession(sessionName),
  );
  return {
    platformCloseError,
    retainExecutionHost,
    saveScriptOutcome,
    shutdownResult: finalization?.shutdown,
    shutdownPrepared: finalization !== undefined,
    implicitShutdownWithheld,
    shutdownStopUnconfirmed: stopUnconfirmed,
  };
}

export function closeCleanupError(
  sessionName: string,
  failures: readonly SessionCleanupFailure[],
  options: { sessionKept: boolean },
): Error | undefined {
  return reportSessionCleanupFailures({
    sessionName,
    phase: 'session_close_cleanup_failed',
    failures,
    ...(options.sessionKept
      ? {
          hint: 'Some session resources failed to release. The session was kept; retry close with the same options, leaving out --save-script once the script is published, to rerun the failed cleanup and release the remaining resources.',
        }
      : {}),
  });
}
