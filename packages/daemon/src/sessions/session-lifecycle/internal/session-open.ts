import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import type { PlatformResourceCleanup } from '../../../core/platform-resource-cleanup.ts';
import { claimOwnerVisible } from '../../session-routing.ts';
import { resolveRequestTargetDeviceSelection } from '../../../core/request-device-resolution.ts';
import {
  describeRefusedOperation,
  resolveOpenApplicationRuntimeUse,
} from '@agent-device/contracts/application-lifecycle-runtime-plan';
import { OPEN_LAUNCH_ARGUMENTS_SUBJECT } from '@agent-device/contracts/application-lifecycle-runtime';
import { expandSessionPath } from '@agent-device/host-kit/session-paths';
import {
  isAndroidAppSimulator,
  webSessionBackendKey,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import type { SessionSurface } from '@agent-device/contracts/session';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionState } from '../../../core/session-state.ts';
import {
  SessionStore,
  SessionCoordinator,
  type SessionOpenRequest,
} from '../../../core/session-store.ts';
import { refreshSessionDeviceIfNeeded } from '../../../resources/session-device-resolution.ts';
import { withKeyedLock } from '@agent-device/kernel/keyed-lock';
import { firstSessionOpenLockKey, firstSessionOpenLocks } from './session-open-locks.ts';
import { requestWebSession } from '../../../core/session-tenant-scope.ts';
import { isWebSession } from '../../web-session-names.ts';
import { resolveOpenTargetDeviceOptions } from '../../../core/open-target-device-resolution.ts';
import { bootStoppedLocalAndroidDevice } from '../../../core/stopped-local-android-device.ts';
import { allowsHostDevice } from '../../../core/daemon-policy.ts';
import { requestCwd } from '../../../core/context.ts';
import type { AndroidEmulatorLaunchIdentity } from '@agent-device/contracts/device-readiness-runtime';
import { startupDeadlineAtMs } from '../../startup-deadline.ts';
import {
  invalidOpenArgs,
  type OpenApplicationRuntime,
  prepareOpenCommandDetails,
  resolveOpenSurfaceResponse,
  validatePreResolvedOpenRequest,
  validateResolvedOpenRequest,
} from './session-open-prepare.ts';
import {
  composeOpenWithInitialSnapshot,
  openComposesInitialSnapshot,
} from './session-open-snapshot.ts';
import { expireRefFrame } from '../../../core/ref-frame.ts';
import type { DeviceClaimReconciler } from '@agent-device/daemon-contracts/device-claims';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import {
  admitRuntimeOperations,
  unsupportedOperationResponse,
  type UnavailableRuntimeResponse,
} from '../../../core/runtime-admission.ts';
import { refusedBeforeDispatch } from '../../../execution/request-dispatch-disclosure.ts';
import {
  markSelectionBootOccurred,
  resolveExistingSessionDeviceSelection,
} from '@agent-device/device-selection/device-selection-resolver';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
} from '../../../core/session-runtime-admission.ts';
import {
  completeOpenCommand,
  openNewSessionWithDeviceClaim,
  resolveBorrowedAttemptClaim,
  renewOpenSessionClaim,
  settleOpenOwnershipAfterPreparation,
  type SessionOpenResult,
} from './session-open-execution.ts';
import { withFailedOpenLaunchCleanup } from './session-open-launch-cleanup.ts';
import { composeAndroidEmulatorLaunchStop } from '../../android-emulator-launch-stop.ts';
import { resolveOpenRuntimeHintPlan } from '../../session-runtime.ts';
import { admitOpenMetro } from './session-metro-forward.ts';
import { requireOpenSessionAdmission } from './session-open-state.ts';
import { errorResponse } from '@agent-device/kernel/contracts';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';

export type SessionOpenCommandInput = Readonly<{
  host: HostEnvironment;
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  platformResourceCleanup?: PlatformResourceCleanup;
  /** This daemon's policy denies `device-shutdown`, so a failed open may not stop its own launch. */
  deviceShutdownDenied?: boolean;
}>;

const openUnavailableResponse: UnavailableRuntimeResponse = (unavailable, operation) => {
  const { command, hint } = describeRefusedOperation('open', operation, unavailable.hint);
  return unsupportedOperationResponse(command, { ...unavailable, hint });
};

async function admitOpenRuntime(
  params: SessionOpenCommandInput,
  req: SessionOpenRequest,
  device: DeviceInfo,
  existingSession?: SessionState,
) {
  const hints = resolveOpenRuntimeHintPlan(
    { ...params, req, device },
    existingSession?.appBundleId,
  );
  if (hints.type === 'response') return hints;
  const use = resolveOpenApplicationRuntimeUse({
    voice: req.flags?.voice === true,
    applyRuntimeHints: hints.plan.applyRuntimeHints,
    clearRemovedRuntimeHints: hints.plan.clearInput !== undefined,
  });
  const admitted = await admitRuntimeOperations({
    device,
    command: 'open',
    subject: req.flags?.launchArgs?.length ? OPEN_LAUNCH_ARGUMENTS_SUBJECT : undefined,
    required: use.required,
    bindDevice: params.bindDevice,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    unavailableResponse: openUnavailableResponse,
  });
  if (admitted.type === 'response')
    return { ...admitted, response: refusedBeforeDispatch(admitted.response) };
  if (req.flags?.voice && !allowsHostDevice(req)) {
    return {
      type: 'response' as const,
      response: refusedBeforeDispatch(
        errorResponse('UNSUPPORTED_OPERATION', 'Use open --voice with a local, unleased session.'),
      ),
    };
  }
  const lifecycle: OpenApplicationRuntime = await admitted.bind<
    typeof use.required,
    readonly [],
    readonly []
  >(device, use);
  return { type: 'runtime' as const, lifecycle, runtimeHintPlan: hints.plan };
}

/** Read-only existing-session open decision shared with bounded resource admission. */
export async function resolveExistingOpenRequest(params: {
  req: DaemonRequest;
  session: SessionState;
  platformServices: DaemonPlatformServices;
}): Promise<
  | { type: 'response'; response: DaemonResponse }
  | {
      type: 'resolved';
      requestedOpenTarget: string | undefined;
      openTarget: string | undefined;
      surface: SessionSurface;
    }
> {
  const { req, session, platformServices } = params;
  if (req.flags?.saveScript) {
    return {
      type: 'response',
      response: errorResponse(
        'INVALID_ARGS',
        'open --save-script can only arm a fresh session. Use the current session without --save-script, or close it and start a fresh session.',
      ),
    };
  }
  const shouldRelaunch = req.flags?.relaunch === true;
  const requestedOpenTarget = req.positionals?.[0];
  const openTarget = requestedOpenTarget ?? (shouldRelaunch ? session.appName : undefined);
  const surface = resolveOpenSurfaceResponse(
    platformServices,
    session.device,
    req.flags?.surface,
    openTarget,
    session.surface,
  );
  if (typeof surface !== 'string') return { type: 'response', response: surface };
  if (!openTarget && surface === 'app') {
    return {
      type: 'response',
      response: shouldRelaunch
        ? invalidOpenArgs('open --relaunch requires an app name or an active session app.')
        : invalidOpenArgs('Session already active. Close it first or pass a new --session name.'),
    };
  }
  const validation = await validateResolvedOpenRequest({
    shouldRelaunch,
    openTarget,
    surface,
    device: session.device,
    platformServices,
  });
  if (validation) return { type: 'response', response: validation };
  return { type: 'resolved', requestedOpenTarget, openTarget, surface };
}

function resolveApkOpenRequest(
  req: SessionOpenRequest,
  device: DeviceInfo,
  host: HostEnvironment,
): SessionOpenRequest {
  const [target, ...rest] = req.positionals ?? [];
  if (
    !isAndroidAppSimulator(device) ||
    !target?.toLowerCase().endsWith('.apk') ||
    URL.canParse(target)
  )
    return req;
  return { ...req, positionals: [expandSessionPath(target, requestCwd(req, host)), ...rest] };
}

// fallow-ignore-next-line complexity
async function handleOpenCommand(params: SessionOpenCommandInput): Promise<SessionOpenResult> {
  const { sessionName, logPath, sessionStore } = params;

  const existingRef = sessionStore.lookup(sessionName);
  let req: SessionOpenRequest = params.req;

  if (!existingRef) {
    const openSlot = new SessionCoordinator(sessionStore).reserve(req, sessionName);
    req = { ...req, internal: { ...req.internal, openSlot } };
  }

  requireOpenSessionAdmission(req, sessionStore, existingRef);
  req = await admitOpenMetro(req, params.platformServices, requestCwd(req, params.host));
  // One `--timeout` budget covers the whole startup: a cold AVD boot and the open preparation.
  const startupDeadline = startupDeadlineAtMs(req.flags?.timeoutMs);
  if (existingRef) {
    const session = sessionStore.requireCurrent(existingRef);
    // A reopen names its browser by the supplied name too: a blank one is no alias of the default.
    if (isWebSession(session)) webSessionBackendKey(requestWebSession(req));
    req = resolveApkOpenRequest(req, session.device, params.host);
    const resolved = await resolveExistingOpenRequest({
      req,
      session,
      platformServices: params.platformServices,
    });
    if (resolved.type === 'response') return resolved;
    const { requestedOpenTarget, openTarget, surface: surfaceResult } = resolved;

    // Reopening renews the claim before anything touches the device, so no other daemon ever sees
    // a device this session is actively coming back to as one its owner walked away from.
    const admittedSession = sessionStore.requireCurrent(existingRef);
    const lostClaim = await renewOpenSessionClaim(
      admittedSession.device,
      admittedSession.deviceClaim,
      params.host.env,
      (owner) => claimOwnerVisible(req, sessionStore, owner),
    );
    if (lostClaim) return { type: 'response', response: lostClaim };

    const device = await refreshSessionDeviceIfNeeded(
      session.device,
      params.platformServices,
      params.host.env,
    );
    const selection = resolveExistingSessionDeviceSelection(device);
    await req.internal?.retainDeviceExecutionLock?.(device.id);
    const admitted = await admitOpenRuntime(params, req, device, session);
    if (admitted.type === 'response') return admitted;
    const { lifecycle, runtimeHintPlan } = admitted;
    // #5129: a reopened attempt re-proves the parent claim it borrowed at open — the fact the
    // record carries, never an inference — and re-verifies it after preparation, before effects.
    const borrowed = resolveBorrowedAttemptClaim({
      req,
      host: params.host,
      device,
      sessionStore,
      borrowedAtOpen: session.borrowedAttemptParent === true,
    });
    if (borrowed.kind === 'lost') return { type: 'response', response: borrowed.response };
    const borrowedParentClaim = borrowed.kind === 'held' ? borrowed.claim : undefined;
    // The preparation can boot a device, clear native hints, or warm a runner. An existing
    // frame becomes stale before those effects, rather than after the later visible launch.
    requireOpenSessionAdmission(req, sessionStore, existingRef);
    const preparedSession = sessionStore.requireCurrent(existingRef);
    expireRefFrame(preparedSession);
    const details = await prepareOpenCommandDetails({
      req,
      startupDeadlineAtMs: startupDeadline,
      logPath,
      surface: surfaceResult,
      openTarget,
      existingSession: preparedSession,
      runtime: lifecycle,
      runtimeHintPlan,
    });

    requireOpenSessionAdmission(req, sessionStore, existingRef);
    const ownershipRefused = await settleOpenOwnershipAfterPreparation({
      req,
      host: params.host,
      device,
      ownClaim: sessionStore.requireCurrent(existingRef).deviceClaim,
      borrowedClaim: borrowedParentClaim,
      sessionStore,
    });
    if (ownershipRefused) return ownershipRefused;

    return await completeOpenCommand({
      req,
      sessionName,
      sessionStore,
      logPath,
      device,
      openTarget,
      openPositionals: requestedOpenTarget
        ? (req.positionals ?? [])
        : openTarget
          ? [openTarget]
          : [],
      ...details,
      lifecycle,
      surface: surfaceResult,
      existingRef,
      selection,
    });
  }

  const shouldRelaunch = req.flags?.relaunch === true;
  const requestedTarget = req.positionals?.[0];
  if (shouldRelaunch && !requestedTarget)
    return {
      type: 'response',
      response: invalidOpenArgs('open --relaunch requires an app argument.'),
    };

  const preResolvedValidation = await validatePreResolvedOpenRequest({
    shouldRelaunch,
    openTarget: requestedTarget,
    platform: req.flags?.platform === 'android' ? 'android' : undefined,
    platformServices: params.platformServices,
  });
  if (preResolvedValidation) return { type: 'response', response: preResolvedValidation };

  const resolved = await resolveRequestTargetDeviceSelection(
    req,
    resolveOpenTargetDeviceOptions(req, params.host.env),
  );
  req = resolveApkOpenRequest(req, resolved.device, params.host);
  const openTarget = req.positionals?.[0];
  await req.internal?.retainDeviceExecutionLock?.(resolved.device.id);
  const surfaceResult = resolveOpenSurfaceResponse(
    params.platformServices,
    resolved.device,
    req.flags?.surface,
    openTarget,
  );
  if (typeof surfaceResult !== 'string') return { type: 'response', response: surfaceResult };

  const validation = await validateResolvedOpenRequest({
    shouldRelaunch,
    openTarget,
    surface: surfaceResult,
    device: resolved.device,
    platformServices: params.platformServices,
  });
  if (validation) return { type: 'response', response: validation };

  const runtimePlanAdmission = await admitOpenRuntime(params, req, resolved.device);
  if (runtimePlanAdmission.type === 'response') return runtimePlanAdmission;
  // A stopped AVD boots before the session claim and the open locks, so the session, its claim
  // and its locks all key on the booted serial rather than the AVD name. The boot fact is stamped
  // on the pre-boot selection, because the booted serial is all the returned device shows.
  // The launch report is what tells this open whether it started a device process at all, and
  // whether the host could name it: a device that was already running reports nothing.
  let launchReported = false;
  let androidLaunchIdentity: AndroidEmulatorLaunchIdentity | undefined;
  const booted = await bootStoppedLocalAndroidDevice({
    device: resolved.device,
    owner: runtimePlanAdmission.lifecycle.owner,
    bindDevice: requireRuntimeBinding(params.bindDevice),
    flags: req.flags ?? {},
    env: params.host.env,
    deadlineAtMs: startupDeadline,
    onAndroidEmulatorLaunch: (identity) => {
      launchReported = true;
      androidLaunchIdentity = identity;
    },
    stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
      sessionStore,
      sessionName,
      workspace: requestCwd(req, params.host),
      command: req.command,
      callerCwd: req.meta?.cwd,
      deviceShutdownDenied: params.deviceShutdownDenied === true,
    }),
  });
  const selection = booted ? { ...markSelectionBootOccurred(resolved), device: booted } : resolved;
  const device = selection.device;

  // Everything after the boot is what may still fail, throw, or be canceled with this launch
  // running and no session to own it.
  return await withFailedOpenLaunchCleanup({
    device,
    launch: { attempted: launchReported, identity: androidLaunchIdentity },
    sessionStore,
    sessionName,
    workspace: requestCwd(req, params.host),
    deviceShutdownDenied: params.deviceShutdownDenied === true,
    launchedProcess: params.platformServices.launchedDeviceProcess,
    run: async () => {
      if (booted) await req.internal?.retainDeviceExecutionLock?.(device.id);
      const admitted = booted ? await admitOpenRuntime(params, req, device) : runtimePlanAdmission;
      if (admitted.type === 'response') return admitted;
      const { lifecycle, runtimeHintPlan } = admitted;
      return await withKeyedLock(
        firstSessionOpenLocks(sessionStore),
        firstSessionOpenLockKey(device),
        async () =>
          await openNewSessionWithDeviceClaim({
            host: params.host,
            req,
            startupDeadlineAtMs: startupDeadline,
            sessionName,
            logPath,
            sessionStore,
            device,
            surface: surfaceResult,
            openTarget,
            lifecycle,
            runtimeHintPlan,
            reconcileOrphanedDeviceClaim: params.reconcileOrphanedDeviceClaim,
            platformServices: params.platformServices,
            platformResourceCleanup: params.platformResourceCleanup,
            selection,
            androidLaunchIdentity,
          }),
      );
    },
  });
}

export async function handleSessionOpenCommands(
  params: SessionOpenCommandInput,
): Promise<DaemonResponse> {
  const result = await handleOpenCommand(params);
  const openResponse = result.response;
  if (result.type !== 'opened' || !openComposesInitialSnapshot(params.req)) return openResponse;
  return await composeOpenWithInitialSnapshot({
    ...params,
    inspectFacts: requireRuntimeFacts(params.inspectFacts),
    bindDevice: requireRuntimeBinding(params.bindDevice),
    openResponse,
    ref: result.ref,
    launchedAtMs: result.launchedAtMs,
    launchedPid: result.launchedPid,
    endedBy: result.endedBy,
  });
}
