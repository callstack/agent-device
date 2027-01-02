import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type { AndroidEmulatorLaunchIdentity } from '@agent-device/contracts/device-readiness-runtime';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  resolveSessionRequestLogPath,
  resolveSessionRunnerLogPath,
} from '@agent-device/daemon-contracts/session-artifact-paths';
import {
  markSelectionBootOccurred,
  type DeviceSelectionResult,
} from '@agent-device/device-selection/device-selection-resolver';
import type { SessionSurface } from '@agent-device/contracts/session';
import type {
  OpenApplicationOutcome,
  OpenApplicationTiming,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { resolveSessionBootOwnership } from './session-boot-ownership.ts';
import { canHostScopedDevices, type DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import type { PlatformResourceCleanup } from '../../../core/platform-resource-cleanup.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { requestCwd } from '../../../core/context.ts';
import type {
  CloseBootOwnership,
  SessionRef,
  SessionRuntimeHints,
  SessionState,
} from '../../../core/session-state.ts';
import {
  abortAuthoringOnSecondOpen,
  armAuthoringOnOpen,
  isAuthoringArmedSession,
  remoteScriptOpen,
} from '../../../core/session-script-publication-capability.ts';
import { isRequestCanceled } from '@agent-device/host-kit/request';
import {
  AppError,
  asAppError,
  createRequestCanceledError,
  readDispatchDisclosure,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { SessionStore, type SessionOpenRequest } from '../../../core/session-store.ts';
import {
  countConfiguredRuntimeHints,
  openApplicationRuntimeHints,
  type ResolvedOpenRuntimeHintPlan,
} from '../../session-runtime.ts';
import { STARTUP_SAMPLE_METHOD, type StartupPerfSample } from './session-startup-metrics.ts';
import { buildOpenResult } from './session-open-surface.ts';
import { planMetroForward } from './session-metro-forward.ts';
import { openComposesInitialSnapshot } from './session-open-snapshot.ts';
import { publishOpenSession, requireOpenSessionAdmission } from './session-open-state.ts';
import {
  markDeferredInteractionOutcome,
  markPostOpenStabilization,
} from '../../../core/deferred-interaction-outcome.ts';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  requestArtifactOwner,
  requestDiagnosticsRecordId,
} from '../../../resources/artifact-tracking.ts';
import {
  prepareOpenCommandDetails,
  type OpenApplicationRuntime,
  type OpenCommandDetails,
  type ReplacedRuntimeHints,
} from './session-open-prepare.ts';
import { findSessionDeviceConflict } from '../../open-device-contention-wait.ts';
import {
  claimOwnerVisible,
  isUnleasedLocalClaimRequest,
  resolveCallerScopeRoot,
  resolvePublicSessionName,
} from '../../session-routing.ts';
import { applicationLifecycleExecutionFromRequest } from '../../application-lifecycle-execution.ts';
import {
  abandonDeviceClaim,
  acquireDeviceClaim,
  canonicalLocalDeviceKey,
  claimMatchesOwnership,
  clearDeviceClaim,
  deviceClaimIdentity,
  findCoveringOpenSessionClaim,
  renewDeviceClaim,
  type DeviceClaim,
  type DeviceClaimAcquireResult,
  type DeviceClaimSessionOwnership,
  type DeviceClaimReconciler,
  type TakenOverDeviceClaim,
} from '@agent-device/daemon-contracts/device-claims';
import { appendResponseWarning } from './session-open-warnings.ts';
import { buildDeviceClaimConflictError } from '../../../resources/device/device-claim-conflict.ts';
import { deviceClaimRuleForOwner } from '../../../resources/device/device-claim-rule.ts';
import { errorResponse, type DaemonResponse } from '@agent-device/kernel/contracts';

const OPEN_CLAIM_REASONS = {
  // The device lost the claim this open was made with; close the session and open the device again.
  claimLost: { reason: 'claim-lost-during-open' },
  // A test attempt can no longer prove the parent claim it borrowed: the parent's claim ended or
  // was replaced, or the request carries no suite parent binding. Re-run the attempt from its
  // suite so it borrows a fresh claim.
  borrowedClaimLost: { reason: 'borrowed-claim-lost-during-open' },
} as const satisfies ReasonTable<'open'>;

export type SessionOpenResult =
  | Readonly<{
      type: 'opened';
      response: DaemonResponse;
      ref: SessionRef;
      launchedAtMs: number | undefined;
      launchedPid: number | undefined;
      endedBy: OpenApplicationOutcome['endedBy'];
    }>
  | Readonly<{ type: 'response'; response: DaemonResponse }>;

type OpenTiming = OpenApplicationTiming & { totalDurationMs?: number };

type NewSessionOpenEffects = { mayHaveStarted: boolean };

function applyOrdinaryScriptRecordingOpenOutcome(params: {
  session: SessionState;
  existingSession: SessionState | undefined;
  saveScriptRequested: boolean;
  remoteDelivery: Parameters<typeof armAuthoringOnOpen>[3];
  responseData: Record<string, unknown>;
  hostCwd: string;
}): void {
  const { session, existingSession, saveScriptRequested, responseData, hostCwd } = params;
  if (!existingSession && saveScriptRequested) {
    // The recorded `open` action's flag ingress applies the explicit path/force right after
    // this arm (`applyRecordedSaveScriptFlags`), exactly as the field writers used to split it.
    armAuthoringOnOpen(session, {}, hostCwd, params.remoteDelivery);
    const publicationId = params.remoteDelivery?.publicationId;
    if (publicationId) responseData.scriptPublicationId = publicationId;
    return;
  }
  if (!isAuthoringArmedSession(existingSession)) return;
  abortAuthoringOnSecondOpen(session);
  appendResponseWarning(
    responseData,
    'Script publication was aborted because this session completed a second open. Start a fresh session with open --save-script to author another script.',
  );
}

/**
 * After the launch, the app the new hints bind to is the only one that keeps native hints. The
 * open already succeeded, so a failed removal from the replaced app becomes a warning, as close
 * treats its own clear as cleanup.
 */
async function clearReplacedRuntimeHints(
  replaced: ReplacedRuntimeHints | undefined,
  openedAppId: string | undefined,
): Promise<string | undefined> {
  if (!replaced || replaced.input.appId === openedAppId) return undefined;
  try {
    await replaced.clear(replaced.input);
    return undefined;
  } catch (error) {
    const message = asAppError(error).message;
    emitDiagnostic({
      level: 'warn',
      phase: 'open_replaced_runtime_hints_clear_failed',
      data: { appId: replaced.input.appId, error: message },
    });
    return `The earlier runtime hints could not be removed from ${replaced.input.appId}: ${message}`;
  }
}

// Default-on for emulators, opt-in via --test-ime on real devices; --no-test-ime forces off.
function shouldActivateAndroidTestIme(device: DeviceInfo, req: DaemonRequest): boolean {
  if (device.platform !== 'android') return false;
  const flag = req.flags?.testIme;
  if (flag !== undefined) return flag;
  return device.kind === 'emulator';
}

function buildStartupPerfSample(
  startedAtMs: number,
  appTarget: string | undefined,
  appBundleId: string | undefined,
): StartupPerfSample | undefined {
  if (!appTarget) return undefined;
  return {
    durationMs: Math.max(0, Date.now() - startedAtMs),
    measuredAt: new Date().toISOString(),
    method: STARTUP_SAMPLE_METHOD,
    appTarget,
    ...(appBundleId ? { appBundleId } : {}),
  };
}

/**
 * Stamps the moment an open established its device, which is the instant a later device boot has to
 * postdate before it can release the claim. A claim this open took, or one its session already held,
 * counts; a session that runs without a claim has nothing to stamp. Losing the claim mid-open ends
 * the open with the refusal every other surface reports, rather than a launch on a device this
 * session no longer owns.
 */
export async function renewOpenSessionClaim(
  device: DeviceInfo,
  ownership: DeviceClaimSessionOwnership | undefined,
  env: HostEnvironment['env'],
  canNameOwner: Parameters<typeof buildDeviceClaimConflictError>[2],
): Promise<DaemonResponse | undefined> {
  if (!ownership) return undefined;
  const renewal = await renewDeviceClaim(ownership, env);
  if (renewal.status === 'renewed') return undefined;
  if (renewal.conflict) {
    return buildDeviceClaimConflictError(device, renewal.conflict, canNameOwner);
  }
  return errorResponse(
    'DEVICE_IN_USE',
    `${device.name} no longer holds the claim this open was made with.`,
    {
      reason: OPEN_CLAIM_REASONS.claimLost.reason,
      deviceKey: ownership.deviceKey,
      hint: 'Close this session and open the device again to claim it.',
    },
  );
}

/**
 * #5129: the borrowed-open record marker. The ownership decision derives it once; the dispatch
 * and provisional publish steps spread it, and an absent projection omits the field entirely.
 */
type BorrowedAttemptParentMarker = Readonly<{ borrowedAttemptParent: true }>;

type CompleteOpenInput = OpenCommandDetails & {
  req: SessionOpenRequest;
  sessionName: string;
  sessionStore: SessionStore;
  logPath: string;
  device: DeviceInfo;
  openTarget?: string;
  openPositionals: string[];
  surface: SessionSurface;
  lifecycle: OpenApplicationRuntime;
  existingRef?: SessionRef;
  deviceClaim?: DeviceClaimSessionOwnership;
  /** #5129: this open borrowed the suite creator's parent claim; the record carries the fact. */
  borrowedAttemptParent?: BorrowedAttemptParentMarker;
  /** The stale claim this open released before taking the device, when there was one. */
  tookOverDeviceClaim?: TakenOverDeviceClaim;
  selection?: DeviceSelectionResult;
  androidLaunchIdentity?: AndroidEmulatorLaunchIdentity;
};

/** A failed attempt on its parent's device may not stop that device's host, so it keeps none. */
function captureFollowsOpen(req: SessionOpenRequest, attempt?: BorrowedAttemptParentMarker) {
  return !attempt && openComposesInitialSnapshot(req);
}

function replacesOpenRuntime(req: SessionOpenRequest) {
  return req.runtime !== undefined && !req.internal?.inheritedOpenRuntime;
}

export async function completeOpenCommand(params: CompleteOpenInput): Promise<SessionOpenResult> {
  const { req, sessionStore, existingRef, device, lifecycle } = params;
  const session = requireOpenSessionAdmission(req, sessionStore, existingRef);
  let failure: unknown;
  const forward = await planMetroForward({
    store: sessionStore,
    positionals: params.openPositionals,
    storedOptOut: params.storedOptOut,
    replace: replacesOpenRuntime(req),
    previous: session?.metroForward,
    device,
    provider: lifecycle.owner.kind === 'provider-runtime',
    metroReverse: req.flags?.metroReverse,
    runtime: params.runtimeHints,
    start: params.startMetroForward,
  });
  let result: SessionOpenResult | undefined;
  try {
    result = await dispatchAndPublishOpen(params, forward);
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await forward.releaseUncommitted(failure, result?.response);
  }
}

async function dispatchAndPublishOpen(
  params: CompleteOpenInput,
  forward: Awaited<ReturnType<typeof planMetroForward>>,
): Promise<SessionOpenResult> {
  const {
    req,
    sessionName,
    sessionStore,
    logPath,
    device,
    openTarget,
    openPositionals,
    appName,
    surface,
    appBundleId,
    runtimeHints,
    replacedRuntimeHints,
    lifecycle,
    existingRef,
    deviceClaim,
    borrowedAttemptParent,
    tookOverDeviceClaim,
    selection,
  } = params;
  const existingSession = requireOpenSessionAdmission(req, sessionStore, existingRef);
  const freshnessBaseline = existingSession?.snapshot;
  const shouldRelaunch = req.flags?.relaunch === true;
  let sessionAppBundleId = appBundleId;
  const appFromUrlLookup = isAppFromUrlLookup(req.positionals?.[0], existingSession);
  const openCommandStartedAtMs = Date.now();
  const preparedSelection = markSelectionBootOccurred(
    selection,
    lifecycle.owner.kind === 'local-family',
  );
  // #4791: the snapshot that says "stopped" is an inference, and the platform's own boot step is the
  // proof. The answer below is what the session records: who owns the stop, and what close must say
  // when the inference is refused.
  const bootOwnership = resolveSessionBootOwnership({
    inferredFromSnapshot: preparedSelection?.bootOccurred === true,
    bootPerformance: params.bootPerformance,
  });

  const provisionalSession = await prepareOpenDispatchSession({
    req,
    sessionName,
    sessionStore,
    device,
    surface,
    sessionAppBundleId,
    appName,
    appFromUrlLookup,
    existingRef,
    bootOwnership,
    ...borrowedAttemptParent,
    androidLaunchIdentity: params.androidLaunchIdentity,
  });
  if (provisionalSession.type === 'response') return provisionalSession;
  const openDispatchRef = provisionalSession.ref;
  requireOpenSessionAdmission(req, sessionStore, openDispatchRef);
  const openDispatchSession = openDispatchRef
    ? sessionStore.requireCurrent(openDispatchRef)
    : undefined;
  const openStartedAtMs = Date.now();
  const markUnconfirmedRelaunch = () => {
    if (existingRef && shouldRelaunch && sessionStore.resolveCurrent(existingRef)) {
      sessionStore.markCloseEffectsUnconfirmed(existingRef);
    }
  };
  const outcome = await lifecycle.operations
    .openApplication({
      target: openTarget,
      positionals: openPositionals,
      outPath: req.flags?.out,
      runtimeLaunchUrl: runtimeHints?.launchUrl,
      appBundleId: sessionAppBundleId,
      urlHandlerUnknown: params.urlHandlerUnknown,
      boundAppBundleId: namedSessionApp(existingSession),
      surface,
      hasExistingSession: existingSession !== undefined,
      relaunch: shouldRelaunch,
      prewarmRunnerBeforeOpen: req.flags?.maestro?.prewarmRunnerBeforeOpen === true,
      enableTestIme: shouldActivateAndroidTestIme(device, req),
      captureFollows: captureFollowsOpen(req, borrowedAttemptParent),
      stateDir: sessionStore.resolveDaemonStateDir(),
      runtimeHints: openApplicationRuntimeHints(
        runtimeHints,
        forward.skipDefaultPortPreferences(lifecycle.operations.applyRuntimeHints),
      ),
      execution: {
        metroRoutePort: forward.routePort,
        ...applicationLifecycleExecutionFromRequest(
          req,
          logPath,
          openDispatchSession?.trace?.outPath,
        ),
      },
    })
    .catch((error: unknown) => {
      const effectsConfirmedOrUndispatched =
        error instanceof AppError && readDispatchDisclosure(error.details) === 'no';
      if (!effectsConfirmedOrUndispatched) markUnconfirmedRelaunch();
      throw error;
    });
  // One id feeds the session and the hint binding, so a later open compares one resolution. Each
  // platform reports the prepared id back when there is one; Android reports the app it saw for a
  // target without one, such as a deep link with no current app.
  sessionAppBundleId ??= outcome.appBundleId;
  const { sessionAppName, ...publicApp } = outcome.urlHandlerUnknown
    ? { sessionAppName: existingSession?.appName, openedUrl: openTarget, appBundleId: undefined }
    : { sessionAppName: appName, appName, appBundleId: sessionAppBundleId };
  const timing: OpenTiming = { ...outcome.timing };
  const startupSample = buildStartupPerfSample(openStartedAtMs, openTarget, publicApp.appBundleId);
  if (isRequestCanceled(req.meta?.requestId)) {
    markUnconfirmedRelaunch();
    const canceled = createRequestCanceledError();
    return {
      type: 'response',
      response: errorResponse(canceled.code, canceled.message, canceled.details),
    };
  }

  requireOpenSessionAdmission(req, sessionStore, openDispatchRef);
  const replacedRuntimeHintsWarning = await clearReplacedRuntimeHints(
    replacedRuntimeHints,
    sessionAppBundleId,
  );
  if (existingRef) {
    markDeferredInteractionOutcome({
      session: sessionStore.requireCurrent(existingRef),
      command: 'open',
      positionals: [],
      flags: undefined,
      androidFreshnessBaseline: freshnessBaseline,
    });
  }
  const sessionStateDir = sessionStore.ensureSessionDir(sessionName);
  const requestLogPath = resolveSessionRequestLogPath(
    sessionStateDir,
    requestDiagnosticsRecordId(req),
    'request-records',
  );
  timing.totalDurationMs = Math.max(0, Date.now() - openCommandStartedAtMs);
  emitDiagnostic({
    level: 'info',
    phase: 'open_timing',
    durationMs: timing.totalDurationMs,
    data: timing,
  });
  const nextRef = publishOpenSession({
    metro: { replace: forward.finish() },
    req,
    sessionStore,
    sessionName,
    existingRef: openDispatchRef,
    device,
    surface,
    appBundleId: sessionAppBundleId,
    appName: sessionAppName,
    appFromUrlLookup,
    deviceClaim,
    ...borrowedAttemptParent,
    bootOwnership,
    androidLaunchIdentity: params.androidLaunchIdentity,
  });
  outcome.commit?.();
  await forward.commit();
  const openResult = buildOpenResult({
    sessionName: openDispatchSession?.name ?? resolvePublicSessionName(req),
    sessionStateDir,
    runnerLogPath: resolveSessionRunnerLogPath(sessionStateDir),
    requestLogPath,
    eventLogPath: sessionStore.resolveEventLogPath(nextRef),
    ...publicApp,
    surface,
    startup: startupSample,
    timing,
    device,
    runtime: runtimeHints,
    runtimeHintCount: countConfiguredRuntimeHints,
    sessionReused: existingSession !== undefined,
    selection: preparedSelection,
    outcome,
    tookOverDeviceClaim,
    hidePreviousClaimOwner: shouldHidePreviousClaimOwner(req, sessionStore, tookOverDeviceClaim),
    replacedRuntimeHintsWarning,
  });
  recordPublishedOpen({
    req,
    sessionStore,
    sessionName,
    ref: nextRef,
    appBundleId: sessionAppBundleId,
    runtimeHints,
    sessionReused: existingRef !== undefined,
    positionals: openPositionals,
    postOpenObservation: timing.postOpenObservation,
    result: openResult,
  });
  return {
    type: 'opened',
    ref: nextRef,
    launchedAtMs: outcome.launchedAtMs,
    launchedPid: outcome.launchedPid,
    endedBy: outcome.endedBy,
    response: {
      ok: true,
      data: { ...openResult, ...forward.report },
    },
  };
}

function shouldHidePreviousClaimOwner(
  req: DaemonRequest,
  sessionStore: SessionStore,
  claim: Parameters<typeof claimOwnerVisible>[2] | undefined,
): boolean {
  return (
    req.internal?.admittedLease?.backend === 'macos-app' ||
    (claim !== undefined && !claimOwnerVisible(req, sessionStore, claim))
  );
}

function recordPublishedOpen(params: {
  req: SessionOpenRequest;
  sessionStore: SessionStore;
  sessionName: string;
  ref: SessionRef;
  appBundleId: string | undefined;
  runtimeHints: SessionRuntimeHints | undefined;
  sessionReused: boolean;
  positionals: string[];
  postOpenObservation: OpenTiming['postOpenObservation'];
  result: Record<string, unknown>;
}): void {
  const { req, sessionStore, sessionName, ref, appBundleId, runtimeHints, result } = params;
  sessionStore.clearCloseEffectsUnconfirmed(ref);
  const session = sessionStore.requireCurrent(ref);
  markPostOpenStabilization(session, params.postOpenObservation, req.flags);
  if (runtimeHints) {
    if (replacesOpenRuntime(req))
      sessionStore.setRuntimeHints(sessionName, runtimeHints, appBundleId, req.flags?.metroReverse);
    else if (appBundleId) sessionStore.bindRuntimeHints(sessionName, appBundleId);
  }
  const remoteOpen = remoteScriptOpen(req.meta);
  applyOrdinaryScriptRecordingOpenOutcome({
    session,
    existingSession: params.sessionReused ? session : undefined,
    saveScriptRequested: Boolean(req.flags?.saveScript),
    remoteDelivery: remoteOpen && { ...remoteOpen, owner: requestArtifactOwner(req) },
    responseData: result,
    hostCwd: sessionStore.host.cwd,
  });
  sessionStore.recordAction(ref, {
    command: 'open',
    positionals: params.positionals,
    flags: req.flags ?? {},
    runtime: req.internal?.verifiedLocalMetro
      ? { ...runtimeHints, metroHost: undefined }
      : req.runtime !== undefined
        ? runtimeHints
        : undefined,
    result,
  });
}

/**
 * Whether the session app stays un-named after this open, judged by what the caller passed, not by
 * the target the open resolved. An open that passes no target, such as a bare `--relaunch`, never
 * names the session app: an attached or URL-resolved app stays un-named. A deep link names no app: the session app is then the URL's scheme
 * owner, unless an earlier open of this session named one. An app a snapshot attached was never
 * named either.
 */
function isAppFromUrlLookup(
  requestedTarget: string | undefined,
  existingSession: SessionState | undefined,
): boolean {
  if (requestedTarget === undefined) return existingSession?.appProvenance !== undefined;
  if (!isDeepLinkTarget(requestedTarget)) return false;
  return !existingSession?.appBundleId || existingSession.appProvenance !== undefined;
}

/** The session app an earlier open named, never one a URL or a snapshot attach bound. */
function namedSessionApp(existingSession: SessionState | undefined): string | undefined {
  return existingSession?.appProvenance === undefined ? existingSession?.appBundleId : undefined;
}

async function prepareOpenDispatchSession(params: {
  req: SessionOpenRequest;
  sessionName: string;
  sessionStore: SessionStore;
  device: DeviceInfo;
  surface: SessionSurface;
  sessionAppBundleId: string | undefined;
  appName: string | undefined;
  appFromUrlLookup: boolean;
  existingRef: SessionRef | undefined;
  bootOwnership: CloseBootOwnership;
  /** #5129: the borrowed-open record field, so the first published record already carries it. */
  borrowedAttemptParent?: true;
  androidLaunchIdentity?: AndroidEmulatorLaunchIdentity;
}): Promise<
  { type: 'session'; ref?: SessionRef } | { type: 'response'; response: DaemonResponse }
> {
  const { req, sessionName, sessionStore, existingRef } = params;
  const beforeDispatch = req.internal?.openLifecycle?.beforeDispatch;
  if (!beforeDispatch) {
    if (existingRef)
      sessionStore.updateOpenDevice(
        existingRef,
        params.device,
        params.bootOwnership,
        params.androidLaunchIdentity,
      );
    return { type: 'session', ref: existingRef };
  }
  const ref = publishOpenSession({
    req,
    sessionName,
    sessionStore,
    existingRef,
    device: params.device,
    surface: params.surface,
    appBundleId: params.sessionAppBundleId,
    appName: params.appName,
    appFromUrlLookup: params.appFromUrlLookup,
    borrowedAttemptParent: params.borrowedAttemptParent,
    bootOwnership: params.bootOwnership,
    androidLaunchIdentity: params.androidLaunchIdentity,
  });
  const lifecycleResponse = await beforeDispatch();
  if (lifecycleResponse && !lifecycleResponse.ok)
    return { type: 'response', response: lifecycleResponse };
  requireOpenSessionAdmission(req, sessionStore, ref);
  return { type: 'session', ref: sessionStore.refresh(ref) };
}

async function acquireDeviceClaimForOwner(params: {
  host: HostEnvironment;
  req: DaemonRequest;
  device: DeviceInfo;
  owner: OpenApplicationRuntime['owner'];
  sessionName: string;
  sessionStore: SessionStore;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  platformServices: DaemonPlatformServices;
}): Promise<DeviceClaimAcquireResult | { status: 'not-required' }> {
  const {
    req,
    device,
    owner,
    sessionName,
    sessionStore,
    reconcileOrphanedDeviceClaim,
    platformServices,
  } = params;
  switch (deviceClaimRuleForOwner(owner)) {
    case 'none':
      return { status: 'not-required' };
    case 'ordinary':
      return await acquireDeviceClaim({
        device,
        session: sessionName,
        workspace: requestCwd(req, params.host),
        stateDir: sessionStore.resolveDaemonStateDir(),
        unleasedLocal: isUnleasedLocalClaimRequest(req),
        env: params.host.env,
        reconcileOrphanedDeviceClaim,
        observeDeviceBoot: platformServices.deviceBootObservation,
      });
  }
}

/**
 * The claim a replay test attempt session (#5129) borrows: this device's record must be exactly
 * the ownership the suite creator's live parent session holds, in this request's workspace root.
 * The binding is the captured parent ref, never a request-supplied name; a host-scoped device
 * keeps its full acquisition.
 */
function findBorrowedAttemptParentClaim(params: {
  req: DaemonRequest;
  host: HostEnvironment;
  device: DeviceInfo;
  sessionStore: SessionStore;
}): DeviceClaim | undefined {
  const parent = params.sessionStore.resolveTestAttemptParent(params.req);
  if (parent === undefined || canHostScopedDevices(params.device)) return undefined;
  const parentOwnership = parent.claimOwnership;
  if (parentOwnership === undefined) return undefined;
  const requestScopeRoot = resolveCallerScopeRoot(requestCwd(params.req, params.host));
  return findCoveringOpenSessionClaim({
    device: params.device,
    parentSession: parent.parentSession,
    parentOwnership,
    coveredClaimIsOwnedByRequest: (claim) =>
      resolveCallerScopeRoot(claim.workspace) === requestScopeRoot,
    env: params.host.env,
  });
}

function borrowedAttemptClaimLostResponse(device: DeviceInfo, deviceKey: string): DaemonResponse {
  return errorResponse(
    'DEVICE_IN_USE',
    `This attempt can no longer prove the parent claim it borrowed for ${device.name}.`,
    {
      reason: OPEN_CLAIM_REASONS.borrowedClaimLost.reason,
      deviceKey,
      hint: 'Re-run the attempt from its test suite so it opens with the suite creator binding while the parent session holds the device.',
    },
  );
}

/**
 * #5129: the post-preparation ownership gate of an open, shared by new and existing sessions:
 * it renews the session's own claim and, for a borrowed attempt open, re-verifies the borrow
 * before any app effect; it returns the refusal when either claim was lost.
 */
export async function settleOpenOwnershipAfterPreparation(params: {
  req: DaemonRequest;
  host: HostEnvironment;
  device: DeviceInfo;
  ownClaim: DeviceClaimSessionOwnership | undefined;
  borrowedClaim: DeviceClaim | undefined;
  sessionStore: SessionStore;
}): Promise<SessionOpenResult | undefined> {
  const reclaimed = await renewOpenSessionClaim(
    params.device,
    params.ownClaim,
    params.host.env,
    (owner) => claimOwnerVisible(params.req, params.sessionStore, owner),
  );
  if (reclaimed) return { type: 'response', response: reclaimed };
  if (params.borrowedClaim === undefined) return undefined;
  // findBorrowedAttemptParentClaim already proves the live parent, the durable record under the
  // parent's address, and the request scope; the borrow must still be that record's ownership.
  const covering = findBorrowedAttemptParentClaim({
    req: params.req,
    host: params.host,
    device: params.device,
    sessionStore: params.sessionStore,
  });
  const stillHeld = covering !== undefined && claimMatchesOwnership(params.borrowedClaim, covering);
  return stillHeld
    ? undefined
    : {
        type: 'response',
        response: borrowedAttemptClaimLostResponse(params.device, params.borrowedClaim.deviceKey),
      };
}

export type BorrowedAttemptClaimResolution =
  | Readonly<{ kind: 'not-borrowed' }>
  | Readonly<{ kind: 'held'; claim: DeviceClaim }>
  | Readonly<{ kind: 'lost'; response: DaemonResponse }>;

/**
 * #5129: resolves a replay test attempt's borrowed parent claim: `held` when the captured
 * parent is live and this device's record is exactly the ownership the attempt borrowed,
 * `lost` when a marked borrower cannot prove the borrow — no trusted parent binding, or no
 * exact record — and `not-borrowed` for every unmarked session, so a claimless flow never
 * infers a borrow. Read-only; it never hands over release authority.
 */
export function resolveBorrowedAttemptClaim(params: {
  req: DaemonRequest;
  host: HostEnvironment;
  device: DeviceInfo;
  sessionStore: SessionStore;
  /** The session record's borrow fact, stamped by the borrowed-open decision at publish. */
  borrowedAtOpen: boolean;
}): BorrowedAttemptClaimResolution {
  if (!params.borrowedAtOpen) return { kind: 'not-borrowed' };
  const claim = findBorrowedAttemptParentClaim(params);
  return claim === undefined
    ? {
        kind: 'lost',
        response: borrowedAttemptClaimLostResponse(
          params.device,
          canonicalLocalDeviceKey(deviceClaimIdentity(params.device)),
        ),
      }
    : { kind: 'held', claim };
}

/**
 * The device-claim decision of a new session open: a test attempt's open borrows the claim its
 * suite creator's parent still holds — the contention check is exempted for that parent alone,
 * acquisition is skipped, and the attempt takes no claim of its own (#5129) — while every other
 * open acquires its own claim. A device or acquisition conflict refuses the open.
 */
async function decideOpenDeviceClaim(params: {
  host: HostEnvironment;
  req: SessionOpenRequest;
  device: DeviceInfo;
  sessionName: string;
  sessionStore: SessionStore;
  lifecycle: OpenApplicationRuntime;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  platformServices: DaemonPlatformServices;
}): Promise<
  | Readonly<{ status: 'refused'; response: DaemonResponse }>
  | Readonly<{
      status: 'granted';
      borrowedClaim: DeviceClaim | undefined;
      ownership: DeviceClaimSessionOwnership | undefined;
      tookOver: TakenOverDeviceClaim | undefined;
      /** #5129: the record marker the publish steps carry; absent when the open did not borrow. */
      borrowedAttemptParent: BorrowedAttemptParentMarker | undefined;
    }>
> {
  const borrowedClaim =
    deviceClaimRuleForOwner(params.lifecycle.owner) === 'ordinary'
      ? findBorrowedAttemptParentClaim({
          req: params.req,
          host: params.host,
          device: params.device,
          sessionStore: params.sessionStore,
        })
      : undefined;
  const conflict = findSessionDeviceConflict({
    req: params.req,
    device: params.device,
    sessionStore: params.sessionStore,
    ...(borrowedClaim === undefined ? {} : { exemptSession: borrowedClaim.session }),
  });
  if (conflict) return { status: 'refused', response: conflict };
  if (borrowedClaim !== undefined)
    return {
      status: 'granted',
      borrowedClaim,
      ownership: undefined,
      tookOver: undefined,
      borrowedAttemptParent: { borrowedAttemptParent: true },
    };
  const ownerClaim = await acquireDeviceClaimForOwner({
    host: params.host,
    req: params.req,
    device: params.device,
    owner: params.lifecycle.owner,
    sessionName: params.sessionName,
    sessionStore: params.sessionStore,
    reconcileOrphanedDeviceClaim: params.reconcileOrphanedDeviceClaim,
    platformServices: params.platformServices,
  });
  if (ownerClaim.status === 'conflict')
    return {
      status: 'refused',
      response: buildDeviceClaimConflictError(params.device, ownerClaim.conflict, (owner) =>
        claimOwnerVisible(params.req, params.sessionStore, owner),
      ),
    };
  return {
    status: 'granted',
    borrowedClaim: undefined,
    ownership: ownerClaim.status === 'acquired' ? ownerClaim.ownership : undefined,
    tookOver: ownerClaim.status === 'acquired' ? ownerClaim.tookOver : undefined,
    borrowedAttemptParent: undefined,
  };
}

export async function openNewSessionWithDeviceClaim(params: {
  host: HostEnvironment;
  req: SessionOpenRequest;
  startupDeadlineAtMs: number | undefined;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  device: DeviceInfo;
  surface: SessionSurface;
  openTarget: string | undefined;
  lifecycle: OpenApplicationRuntime;
  runtimeHintPlan: ResolvedOpenRuntimeHintPlan;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  selection?: DeviceSelectionResult;
  androidLaunchIdentity?: AndroidEmulatorLaunchIdentity;
  platformServices: DaemonPlatformServices;
  platformResourceCleanup?: PlatformResourceCleanup;
}): Promise<SessionOpenResult> {
  const {
    req,
    sessionName,
    logPath,
    sessionStore,
    device,
    surface,
    openTarget,
    lifecycle,
    runtimeHintPlan,
    reconcileOrphanedDeviceClaim,
    selection,
    platformServices,
  } = params;
  requireOpenSessionAdmission(req, sessionStore, undefined);
  const claimDecision = await decideOpenDeviceClaim({
    host: params.host,
    req,
    device,
    sessionName,
    sessionStore,
    lifecycle,
    reconcileOrphanedDeviceClaim,
    platformServices,
  });
  if (claimDecision.status === 'refused')
    return { type: 'response', response: claimDecision.response };
  const {
    borrowedClaim: borrowedParentClaim,
    ownership: deviceClaim,
    tookOver: tookOverDeviceClaim,
    borrowedAttemptParent,
  } = claimDecision;
  const effects: NewSessionOpenEffects = { mayHaveStarted: false };
  // A kept runner holds the closed app, and an open that failed may not have reset it.
  const stopKeptExecutionHost = async () => {
    // Another session on the device uses its runner.
    if (sessionStore.findDeviceConflictHolder(device.id, sessionName)) return;
    await params.platformResourceCleanup?.stopKeptExecutionHost(device).catch((error: unknown) => {
      emitDiagnostic({
        level: 'warn',
        phase: 'open_kept_execution_host_stop_failed',
        data: { deviceId: device.id, error: String(error) },
      });
    });
  };
  const rollbackOpen = async () => {
    await stopKeptExecutionHost();
    await rollbackNewSessionClaim({
      ownership: deviceClaim,
      effects,
      sessionName,
      sessionStore,
      env: params.host.env,
    });
  };
  try {
    requireOpenSessionAdmission(req, sessionStore, undefined);
    const details = await prepareOpenCommandDetails({
      req,
      startupDeadlineAtMs: params.startupDeadlineAtMs,
      logPath,
      surface,
      openTarget,
      runtime: lifecycle,
      runtimeHintPlan,
    });
    // Preparation can boot the device or warm caches, but it cannot establish session ownership.
    // Stamping here is what covers a boot preparation caused for this very open; from
    // `completeOpenCommand` on, a relaunch-close or a runtime-hint write may already have touched the
    // app, so a failure from that point cannot prove ownership was never established.
    const ownershipRefused = await settleOpenOwnershipAfterPreparation({
      req,
      host: params.host,
      device,
      ownClaim: deviceClaim,
      borrowedClaim: borrowedParentClaim,
      sessionStore,
    });
    if (ownershipRefused) {
      await stopKeptExecutionHost();
      return ownershipRefused;
    }
    effects.mayHaveStarted = true;
    const requestedPositionals = req.positionals ?? [];
    // `open <app> <url>` carries both positionals. Collapsing to the resolved target would drop the
    // URL of every deep-linked first open.
    const resolvedOpenTarget = openTarget ?? details.appBundleId;
    const response = await completeOpenCommand({
      req,
      sessionName,
      sessionStore,
      logPath,
      device,
      openTarget: resolvedOpenTarget,
      openPositionals:
        requestedPositionals.length > 0
          ? requestedPositionals
          : resolvedOpenTarget
            ? [resolvedOpenTarget]
            : [],
      ...details,
      lifecycle,
      surface,
      deviceClaim,
      borrowedAttemptParent,
      tookOverDeviceClaim,
      selection,
      androidLaunchIdentity: params.androidLaunchIdentity,
    });
    if (!response.response.ok) await rollbackOpen();
    return response;
  } catch (error) {
    await rollbackOpen();
    throw error;
  }
}

async function rollbackNewSessionClaim(params: {
  ownership: DeviceClaimSessionOwnership | undefined;
  effects: NewSessionOpenEffects;
  sessionName: string;
  sessionStore: SessionStore;
  env: HostEnvironment['env'];
}): Promise<void> {
  const { ownership, effects, sessionName, sessionStore, env } = params;
  if (!ownership) return;
  if (!effects.mayHaveStarted) {
    await clearDeviceClaim(ownership, env);
    return;
  }
  if (sessionStore.get(sessionName)?.deviceClaim?.ownerToken === ownership.ownerToken) return;
  const outcome = await abandonDeviceClaim(ownership, env);
  emitDiagnostic({
    level: 'warn',
    phase: 'device_claim_open_effects_unconfirmed',
    data: { deviceKey: ownership.deviceKey, outcome },
  });
}
