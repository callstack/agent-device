import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import type { LaunchedDeviceProcessService } from '@agent-device/contracts/device-boot';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { getRequestSignal } from '@agent-device/host-kit/request';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import type { LeaseLifecycleProvider, TargetShutdownResult } from '@agent-device/contracts/device';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionRef, SessionState } from '../../../core/session-state.ts';
import { SessionStore } from '../../../core/session-store.ts';
import { successText, withSuccessText } from '@agent-device/kernel/success-text';
import { resolveCommandDevice } from '../../../resources/session-device-resolution.ts';
import { expireRefFrame } from '../../../core/ref-frame.ts';
import type { LeaseRegistry } from '../../../resources/lease-registry.ts';
import {
  beginSessionLeaseEnd,
  parentLeaseHold,
  releaseSessionLease,
  verifiedParentNamesSessionApp,
  type ParentLeaseHold,
} from '../../lease-lifecycle.ts';
import { recordEndedLease } from '../../../core/request-ended-leases.ts';
import { releaseTargetLease } from '../../target-lease-release.ts';
import {
  hasRepairPlatformCloseReceipt,
  isRepairArmedSession,
  recordRepairPlatformClose,
} from '../../../core/session-replay-transaction.ts';
import {
  isAuthoringArmedSession,
  remoteCloseScriptDelivery,
  type RemoteCloseScript,
} from '../../../core/session-script-publication-capability.ts';
import type { SessionCleanupFailure } from '../../session-teardown.ts';
import { isWebSession } from '../../web-session-names.ts';
import {
  clearDeviceClaim,
  findAbandonedDeviceClaims,
  ownershipFromClaim,
  type DeviceClaimSelectors,
} from '@agent-device/daemon-contracts/device-claims';
import { namesSessionExplicitly } from '@agent-device/kernel/record';
import { callerSessionName } from '../../../core/session-tenant-scope.ts';
import { claimOwnerVisible } from '../../session-routing.ts';
import { applicationLifecycleExecutionFromRequest } from '../../application-lifecycle-execution.ts';
import { requiresRuntimeHintsClear, runtimeHintsClearInput } from '../../session-runtime.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import {
  buildRetriableRepairCloseFailureResponse,
  commitRepairScriptBeforeClose,
  finalizeOrdinaryCloseScript,
} from './session-close-script.ts';
import {
  admitCloseRuntime,
  requireReadyForNamedClose,
  type CloseRuntime,
} from './session-close-runtime-admission.ts';
import { appendResponseWarning } from './session-open-warnings.ts';
import {
  closeCleanupError,
  runSessionCloseTeardown,
  type ImplicitShutdownWithheldReason,
} from './session-close-lifecycle-teardown.ts';
import type { PlatformResourceCleanup } from '../../../core/platform-resource-cleanup.ts';
import { errorResponse } from '@agent-device/kernel/contracts';
import { resolveCloseTargetRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import { CLOSE_BOOT_OWNER_UNVERIFIED_REASONS } from '@agent-device/contracts/device-boot';
import { admitRuntimeUse } from '../../../core/runtime-admission.ts';

export type SessionCloseCommandInput = Readonly<{
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  sessionRef?: SessionRef;
  leaseRegistry: LeaseRegistry;
  leaseLifecycleProvider?: LeaseLifecycleProvider;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  platformResourceCleanup?: PlatformResourceCleanup;
  deviceShutdownDenied?: boolean;
  retainDeviceExecutionLock?: (deviceId: string) => Promise<void>;
}>;

function toRepairPlatformCloseFailure(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new AppError('COMMAND_FAILED', `The platform close failed: ${detail}`, {
    hint: 'The repair transaction was not committed because the platform close failed; fix the underlying issue and retry close --save-script.',
  });
}

type RepairClosePreparation =
  | { repairArmed: boolean; healedScriptPath?: string; aborted?: boolean }
  | { response: DaemonResponse };

/**
 * The positionals the platform close receives. A close without an app closes the session app,
 * the way `close <app>` does (#4684). A web session always dispatches, with no app. A native
 * session that never opened an app has nothing to close.
 */
function platformCloseTarget(
  req: DaemonRequest,
  session: SessionState,
  parentNamesSessionApp: boolean,
): string[] | undefined {
  if (req.positionals && req.positionals.length > 0) return req.positionals;
  if (req.flags?.keepApp) return undefined;
  if (isWebSession(session)) return [];
  // An attached app was running before the session bound it, so a bare close leaves it running.
  if (session.appProvenance === 'attached') return undefined;
  // #5774: a verified live parent on this device still names this session's app, so a bare close
  // leaves it running for the parent's record, the way an attached app stays running.
  if (parentNamesSessionApp) return undefined;
  return session.appBundleId ? [session.appBundleId] : undefined;
}

async function prepareRepairClose(params: {
  req: DaemonRequest;
  ref: SessionRef;
  logPath: string;
  sessionStore: SessionStore;
  lifecycle: CloseRuntime;
}): Promise<RepairClosePreparation> {
  const { req, ref, logPath, sessionStore, lifecycle } = params;
  const session = sessionStore.requireCurrent(ref);
  const repairArmed = isRepairArmedSession(session);
  // #5774: one resolution feeds the receipt and the dispatch, so both carry the same target.
  const parentNamesSessionApp = verifiedParentNamesSessionApp({ req, ref, session, sessionStore });
  const closeReceipt = JSON.stringify(
    platformCloseTarget(req, session, parentNamesSessionApp) ?? [],
  );
  if (repairArmed && !hasRepairPlatformCloseReceipt(session, closeReceipt)) {
    const platformCloseError = await dispatchTargetedPlatformClose({
      req,
      session,
      logPath,
      lifecycle,
      parentNamesSessionApp,
    });
    if (platformCloseError) {
      // Platform-close failure leaves the transaction state unchanged: no receipt is recorded,
      // so the retry dispatches afresh.
      return {
        response: buildRetriableRepairCloseFailureResponse(
          session,
          toRepairPlatformCloseFailure(platformCloseError),
        ),
      };
    }
    recordRepairPlatformClose(sessionStore.requireCurrent(ref), closeReceipt);
  }
  const repairCommit = commitRepairScriptBeforeClose(sessionStore, ref, req);
  if (repairCommit.kind === 'failed') {
    // Publication failure retains target, force, and the close receipt; the same-identity retry
    // skips close dispatch above.
    return {
      response: buildRetriableRepairCloseFailureResponse(session, repairCommit.error),
    };
  }
  return {
    repairArmed,
    ...(repairCommit.kind === 'committed' && repairCommit.path
      ? { healedScriptPath: repairCommit.path }
      : {}),
    ...(repairCommit.kind === 'aborted' ? { aborted: true } : {}),
  };
}

function providerShutdownRequested(req: DaemonRequest, lifecycle: CloseRuntime): boolean {
  return (
    req.flags?.shutdown === true &&
    lifecycle.operations.shutdownTarget !== undefined &&
    lifecycle.owner.kind === 'provider-runtime'
  );
}

async function releaseProviderLeaseForClose(params: {
  shutdownPrepared: boolean;
  cleanupFailures: SessionCleanupFailure[];
  sessionName: string;
  req: DaemonRequest;
  session: SessionState;
  leaseRegistry: LeaseRegistry;
  leaseLifecycleProvider: LeaseLifecycleProvider | undefined;
  lifecycle: CloseRuntime;
  /** #5129: the verified current parent still holds this lease, so the attempt does not release it. */
  withholdLeaseRelease: boolean;
}): Promise<{
  endedLeaseId?: string;
  providerData?: Record<string, unknown>;
  shutdownResult?: TargetShutdownResult;
  response?: DaemonResponse;
}> {
  try {
    if (params.withholdLeaseRelease) return {};
    let providerRelease:
      | { endedLeaseId: string; providerData?: Record<string, unknown> }
      | undefined;
    let shutdownResult: TargetShutdownResult | undefined;
    const shutdownTarget = providerShutdownRequested(params.req, params.lifecycle)
      ? params.lifecycle.operations.shutdownTarget
      : undefined;
    if (shutdownTarget && !params.shutdownPrepared) {
      throw (
        closeCleanupError(params.sessionName, params.cleanupFailures, { sessionKept: true }) ??
        new AppError('COMMAND_FAILED', 'Target shutdown preparation failed. Retry close.')
      );
    }
    beginSessionLeaseEnd(params.session.lease, params.leaseRegistry, shutdownTarget !== undefined);
    if (shutdownTarget) {
      shutdownResult = await shutdownTarget({
        releaseLease: async (leaseId) => {
          const result = await releaseTargetLease({
            ...params,
            owner: params.lifecycle.owner,
            leaseId,
          });
          providerRelease = { endedLeaseId: leaseId, providerData: result.provider };
          return result.shutdown;
        },
      });
    }
    if (providerRelease) return { ...providerRelease, shutdownResult };
    const { endedLeaseId, providerData } = await releaseSessionLease(params);
    return { endedLeaseId, providerData, shutdownResult };
  } catch (error) {
    const normalized = normalizeError(error);
    return {
      response: {
        ok: false,
        error: {
          ...normalized,
          hint: 'The target could not be shut down or released. Retry close after resolving the failure.',
          details: { ...normalized.details, session: params.sessionName },
          retriable: true,
        },
      },
    };
  }
}

async function dispatchTargetedPlatformClose(params: {
  req: DaemonRequest;
  session: SessionState;
  logPath: string;
  lifecycle: CloseRuntime;
  /**
   * #5774: the verified live parent still names this session's app on this device. Only the
   * bare-close target consults it; a close carrying explicit positionals never does.
   */
  parentNamesSessionApp: boolean;
}): Promise<unknown> {
  const { req, session, logPath, lifecycle, parentNamesSessionApp } = params;
  const positionals = platformCloseTarget(req, session, parentNamesSessionApp);
  if (!positionals) return undefined;
  try {
    await lifecycle.operations.closeApplication({
      positionals,
      outPath: req.flags?.out,
      appBundleId: session.appBundleId,
      surface: session.surface ?? 'app',
      ...(req.internal?.closeAppOnly ? {} : { endingSession: true as const }),
      ...(req.internal?.killApp === true ? { mode: 'kill' as const } : {}),
      execution: applicationLifecycleExecutionFromRequest(req, logPath, session.trace?.outPath),
    });
    return undefined;
  } catch (error) {
    return error;
  }
}

// Live evidence (2026-08-02): a plain `open` followed by `close --save-script` used to fold into
// the authoring lifecycle at close time (`applyRecordedSaveScriptFlags`'s `none -> authoring`
// branch) and publish anyway. That silently produces a script whose actions carry selector
// fallback chains but no `target-v1` recording-time evidence — degraded replay verification with
// no signal to the caller. Recording-time evidence can only be captured from action zero
// (`armAuthoringOnOpen`), so an unarmed session has nothing to retroactively arm; the only
// correct response is refusal, before any teardown or publication work runs.
//
// #1533 (aborted-mid-recording) is the adjacent already-armed case: this refusal promises "plain
// close tears down without writing", and an ABORTED authoring lifecycle keeps that promise —
// recording is derived from the lifecycle (`isSessionRecording`), so no surface can re-arm it
// behind the terminal status, and the writer refuses to publish it from every path that reaches it.
function assertTerminalRecordingCloseAllowed(req: DaemonRequest, session: SessionState): void {
  if (!req.flags?.saveScript) return;
  if (isAuthoringArmedSession(session)) return;
  const state = session.scriptPublication;
  if (state?.kind === 'repair') return;
  if (state === undefined || state.kind === 'none') {
    throw new AppError(
      'INVALID_ARGS',
      'close --save-script cannot publish this session: recording was not armed before this journey began, so there is no recording-time target evidence to publish.',
      {
        hint: 'Retry with plain close (it tears down without writing). To capture a publishable recording, start a fresh session with open <app> --save-script[=<path>].',
      },
    );
  }
  throw new AppError(
    'INVALID_ARGS',
    `close --save-script cannot ${state.status === 'published' ? 're-publish' : 'publish'} this terminal recording. Retry with plain close; it will tear down the session without writing.`,
  );
}

/**
 * A session on an app device closes only its own app (ADR 0035). The platform resolves the target
 * before any teardown, the way open does, and refuses another app, so the session and its
 * resources stay intact; the platform close refuses it too.
 */
async function refuseCloseOutsideAppDevice(params: {
  session: SessionState;
  app: string | undefined;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
}): Promise<DaemonResponse | undefined> {
  const { session, app } = params;
  if (!session.device.hostApp || !app) return undefined;
  const admitted = await admitRuntimeUse({
    command: 'close',
    device: session.device,
    use: resolveCloseTargetRuntimeUse,
    inspectFacts: params.inspectFacts,
    bindDevice: params.bindDevice,
    platformServices: params.platformServices,
  });
  if (admitted.type === 'response') return admitted.response;
  await admitted.runtime.operations.resolveOpenTarget({
    target: app,
    surface: 'app',
  });
  return undefined;
}

export async function handleSessionCloseCommands(
  params: SessionCloseCommandInput,
): Promise<DaemonResponse> {
  if (
    params.req.flags?.keepApp === true &&
    params.req.positionals &&
    params.req.positionals.length > 0
  ) {
    return errorResponse('INVALID_ARGS', 'close --keep-app cannot be combined with an app target.');
  }
  return await executeSessionCloseCommand(params);
}

async function executeSessionCloseCommand(
  params: SessionCloseCommandInput,
): Promise<DaemonResponse> {
  const { req, sessionName, logPath, sessionStore, leaseRegistry, leaseLifecycleProvider } = params;
  const ref = params.sessionRef ?? sessionStore.lookup(sessionName);
  if (!ref) {
    const released = await releaseAbandonedClaimsOfSession({ ...params, env: params.host.env });
    if (released) return released;
    return await closeWithoutSession({
      req,
      sessionName,
      logPath,
      env: params.host.env,
      inspectFacts: params.inspectFacts,
      platformServices: params.platformServices,
      bindDevice: params.bindDevice,
    });
  }
  let session = sessionStore.requireCurrent(ref);
  assertTerminalRecordingCloseAllowed(req, session);
  const app = req.positionals?.[0];
  const outsideAppDevice = await refuseCloseOutsideAppDevice({
    session,
    app,
    inspectFacts: params.inspectFacts,
    bindDevice: params.bindDevice,
    platformServices: params.platformServices,
  });
  if (outsideAppDevice) return outsideAppDevice;
  if (req.internal?.closeAppOnly === true && !app) {
    return errorResponse('INVALID_ARGS', 'App-only close requires an app target');
  }
  if (!params.platformResourceCleanup) {
    throw new AppError(
      'INTERNAL_ERROR',
      'Platform resource cleanup was not supplied by root runtime composition',
    );
  }
  const platformResourceCleanup = params.platformResourceCleanup;
  const admission = await admitCloseRuntime({
    device: session.device,
    appOnly: req.internal?.closeAppOnly === true,
    clearRuntimeHints:
      req.internal?.closeAppOnly !== true &&
      requiresRuntimeHintsClear(
        runtimeHintsClearInput(sessionStore.getRuntimeHints(sessionName), session.appBundleId),
      ),
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
  });
  if (admission.type === 'response') return admission.response;
  session = sessionStore.requireCurrent(ref);
  await requireReadyForNamedClose(admission.runtime, app, session.appBundleId);
  // Teardown can restore durable IME state, terminate an app, or shut down a target. All are
  // mutating leaves, so invalidate the frame before the first teardown phase, not after dispatch.
  expireRefFrame(session);
  if (req.internal?.closeAppOnly === true && app) {
    return await closeAppWithoutEndingSession({
      req,
      session,
      logPath,
      lifecycle: admission.runtime,
      app,
    });
  }
  const repair = await prepareRepairClose({
    req,
    ref,
    logPath,
    sessionStore,
    lifecycle: admission.runtime,
  });
  if ('response' in repair) return repair.response;
  const closed = await markSessionKeptAfterTeardown(sessionStore, ref, () =>
    runCloseTeardownAndRelease({
      env: params.host.env,
      req,
      ref,
      logPath,
      sessionStore,
      leaseRegistry,
      leaseLifecycleProvider,
      lifecycle: admission.runtime,
      repairArmed: repair.repairArmed,
      platformResourceCleanup,
      observeLocalAndroidAdbSerials: params.platformServices.observeLocalAndroidAdbSerials,
      launchedProcess: params.platformServices.launchedDeviceProcess,
      deviceShutdownDenied: params.deviceShutdownDenied,
    }),
  );
  if (closed.kind === 'response') return closed.response;
  // A session that a snapshot started after the failed open holds no claim of its own.
  const { id, platform } = session.device;
  await releaseAbandonedClaims({ ...params, env: params.host.env }, { platform }, id);
  const response = buildCloseSuccessResponse({
    session,
    repair,
    requestedSaveScript: Boolean(req.flags?.saveScript),
    shutdownResult: closed.shutdownResult,
    providerData: closed.providerData,
    implicitShutdownWithheld: closed.implicitShutdownWithheld,
    shutdownStopUnconfirmed: closed.shutdownStopUnconfirmed,
  });
  return remoteCloseScriptDelivery(response, closed.remoteScript);
}

/**
 * #4237: the one owner of "a kept session is marked". A close that ran its teardown either retires
 * the session or keeps it for a retried close, whichever step failed (platform close, cleanup, or
 * provider lease release). Every kept session is marked, so daemon idle reap never waits on it.
 */
async function markSessionKeptAfterTeardown<Result>(
  sessionStore: SessionStore,
  ref: SessionRef,
  finalize: () => Promise<Result>,
): Promise<Result> {
  try {
    return await finalize();
  } finally {
    if (sessionStore.resolveCurrent(ref)) sessionStore.markCloseEffectsUnconfirmed(ref);
  }
}

type SessionCloseFinalization =
  | { kind: 'response'; response: DaemonResponse }
  | {
      kind: 'closed';
      providerData?: Record<string, unknown>;
      shutdownResult?: TargetShutdownResult;
      /** What close delivers for a remote recording, taken from the close-time write (ADR 0016). */
      remoteScript?: RemoteCloseScript;
      /** #4162/#4585/#4791: why a plain close did not request the implicit stop, if it did not. */
      implicitShutdownWithheld?: ImplicitShutdownWithheldReason;
      shutdownStopUnconfirmed: boolean;
    };

function requireReleasableSession(
  session: SessionState,
  sessionName: string,
  cleanupFailures: SessionCleanupFailure[],
  platformCloseError: unknown,
): void {
  if (!session.deviceClaim && !cleanupFailures.some((failure) => failure.retryOnClose)) return;
  const cleanupError = closeCleanupError(sessionName, cleanupFailures, { sessionKept: true });
  const blockingError = platformCloseError ?? cleanupError;
  if (!blockingError) return;
  if (session.deviceClaim) {
    emitDiagnostic({
      level: 'warn',
      phase: 'device_claim_close_effects_unconfirmed',
      data: { deviceKey: session.deviceClaim.deviceKey, session: sessionName },
    });
  }
  throw blockingError;
}

// Everything between a settled repair decision and a success response:
// failure-isolated resource teardown, provider lease release, then (only
// once both are known) the device-claim clear and session delete. A failed
// teardown that withholds the device claim keeps the session and its lease
// for a retried close; a failed lease release keeps the session retryable
// too (`{kind:'response'}`).
async function runCloseTeardownAndRelease(params: {
  env: HostEnvironment['env'];
  req: DaemonRequest;
  ref: SessionRef;
  logPath: string;
  sessionStore: SessionStore;
  leaseRegistry: LeaseRegistry;
  leaseLifecycleProvider: LeaseLifecycleProvider | undefined;
  lifecycle: CloseRuntime;
  repairArmed: boolean;
  platformResourceCleanup: PlatformResourceCleanup;
  observeLocalAndroidAdbSerials: DaemonPlatformServices['observeLocalAndroidAdbSerials'];
  deviceShutdownDenied?: boolean;
  /** The host process this session's `open` launched, as the root-composed owner answers for it. */
  launchedProcess: LaunchedDeviceProcessService;
}): Promise<SessionCloseFinalization> {
  const { req, ref, logPath, sessionStore, leaseRegistry, leaseLifecycleProvider, lifecycle } =
    params;
  const { address: sessionName } = ref;
  const cleanupFailures: SessionCleanupFailure[] = [];
  // #5129: one parent lease hold per close; the lease-truth, retention veto, release withholding,
  // and retirement skip all read it below.
  const hold = parentLeaseHold({
    req,
    ref,
    session: sessionStore.requireCurrent(ref),
    sessionStore,
  });
  const {
    platformCloseError: appStopError,
    retainExecutionHost,
    saveScriptOutcome,
    shutdownPrepared,
    shutdownResult,
    implicitShutdownWithheld,
    shutdownStopUnconfirmed,
  } = await runSessionCloseTeardown({
    env: params.env,
    leaseRegistry,
    req,
    ref,
    logPath,
    sessionStore,
    lifecycle,
    cleanupFailures,
    repairArmed: params.repairArmed,
    dispatchTargetedPlatformClose,
    finalizeOrdinaryCloseScript,
    platformResourceCleanup: params.platformResourceCleanup,
    deviceShutdownDenied: params.deviceShutdownDenied,
    parentLeaseHold: hold,
    launchedProcess: params.launchedProcess,
  });
  const mayRetireAfterAppStopError =
    cleanupFailures.length === 0 && (await isAndroidCloseSerialAbsent(appStopError, params));
  const platformCloseError = mayRetireAfterAppStopError ? undefined : appStopError;
  let session = sessionStore.resolveCurrent(ref);
  if (!session && appStopError) throw appStopError;
  session ??= sessionStore.requireCurrent(ref);
  requireReleasableSession(session, sessionName, cleanupFailures, platformCloseError);
  const leaseRelease = await releaseProviderLeaseForClose({
    req,
    session,
    leaseRegistry,
    leaseLifecycleProvider,
    lifecycle,
    shutdownPrepared,
    cleanupFailures,
    sessionName,
    withholdLeaseRelease: hold !== 'none',
  });
  if (leaseRelease.response) return { kind: 'response', response: leaseRelease.response };
  session = sessionStore.resolveCurrent(ref) ?? session;
  const cleanupError = closeCleanupError(sessionName, cleanupFailures, { sessionKept: false });
  const closeError = platformCloseError ?? cleanupError;
  await retireClosedSession({
    env: params.env,
    req,
    ref,
    session,
    sessionStore,
    leaseRegistry,
    retainExecutionHost,
    parentLeaseHold: hold,
    closeError,
    endedLeaseId: leaseRelease.endedLeaseId,
  });
  if (closeError) throw closeError;
  if (saveScriptOutcome.error) throw saveScriptOutcome.error;
  return {
    kind: 'closed',
    providerData: leaseRelease.providerData,
    shutdownResult: leaseRelease.shutdownResult ?? shutdownResult,
    remoteScript: saveScriptOutcome.remote,
    implicitShutdownWithheld,
    shutdownStopUnconfirmed,
  };
}

async function isAndroidCloseSerialAbsent(
  error: unknown,
  {
    req,
    ref,
    sessionStore,
    lifecycle,
    observeLocalAndroidAdbSerials,
  }: {
    req: DaemonRequest;
    ref: SessionRef;
    sessionStore: SessionStore;
    lifecycle: CloseRuntime;
    observeLocalAndroidAdbSerials: DaemonPlatformServices['observeLocalAndroidAdbSerials'];
  },
): Promise<boolean> {
  if (
    !(error instanceof AppError) ||
    error.details?.reason !== 'android-process-probe-unavailable' ||
    lifecycle.owner.kind !== 'local-family' ||
    lifecycle.owner.family !== 'android' ||
    req.positionals?.length ||
    req.flags?.shutdown ||
    req.flags?.saveScript ||
    req.internal?.killApp
  ) {
    return false;
  }
  const signal = getRequestSignal(req.meta?.requestId);
  const serials = await observeLocalAndroidAdbSerials(signal).catch(() => undefined);
  const serial = sessionStore.resolveCurrent(ref)?.device.id;
  if (signal?.aborted || !serial || !adbInventoryOmitsSerial(serials, serial)) return false;
  emitDiagnostic({
    level: 'warn',
    phase: 'android_app_stop_skipped_device_absent',
    data: { serial },
  });
  return true;
}

function adbInventoryOmitsSerial(serials: readonly string[] | undefined, serial: string): boolean {
  return serials !== undefined && !serials.includes(serial);
}

async function retireClosedSession(params: {
  env: HostEnvironment['env'];
  req: DaemonRequest;
  ref: SessionRef;
  session: SessionState;
  sessionStore: SessionStore;
  leaseRegistry: LeaseRegistry;
  retainExecutionHost: boolean;
  /** #5129: the parent lease hold computed once for this close. */
  parentLeaseHold: ParentLeaseHold;
  closeError: unknown;
  endedLeaseId?: string;
}): Promise<void> {
  const {
    env,
    req,
    ref,
    session,
    sessionStore,
    leaseRegistry,
    retainExecutionHost,
    parentLeaseHold,
    closeError,
    endedLeaseId,
  } = params;
  const leaseId = session.lease?.leaseId;
  if (leaseId && leaseRegistry.isLeaseEndPending(leaseId)) {
    try {
      if ((await clearDeviceClaim(session.deviceClaim, env)) === 'unattributable')
        throw new AppError('DEVICE_IN_USE', 'Lease device claim release is unknown');
    } catch (error) {
      leaseRegistry.markLeaseReleaseUnknown(leaseId, 'device-claim-release-unconfirmed');
      throw leaseRegistry.leaseEndRefusal(leaseId) ?? error;
    }
  } else if (!closeError) await clearDeviceClaim(session.deviceClaim, env);
  // #5129: a verified live parent still holds this lease on this device: the runner stays for
  // the parent through finalization, but the child's retirement registers no sessionless host —
  // that registration would block the parent's own lease-end confirmation. A parent on another
  // device (a shard-moved attempt) does not suppress: this device's runner settles with the
  // session.
  sessionStore.retire(ref, {
    retainExecutionHost: retainExecutionHost && parentLeaseHold !== 'same-device',
  });
  if (
    leaseId &&
    sessionStore.leasedSessionRefs(leaseId).length === 0 &&
    sessionStore.listRetainedExecutionHosts(leaseId).length === 0
  )
    leaseRegistry.confirmLeaseEnd(leaseId, 'sessionsSettled');
  if (endedLeaseId && !leaseRegistry.isLeaseEndPending(endedLeaseId))
    recordEndedLease(req, endedLeaseId);
}

/**
 * #4162/#4585/#4791: each withheld implicit stop and the warning close reports for it — one
 * exhaustive table, so a reason cannot ship without its warning.
 */
const IMPLICIT_SHUTDOWN_WITHHELD_WARNINGS: Readonly<
  Record<ImplicitShutdownWithheldReason, (session: SessionState) => string>
> = {
  // The close owed the stop its own open booted, but the daemon's policy denies `device-shutdown`.
  'denied-by-policy': () =>
    "This session's open booted this device and close would stop it, but this daemon's policy denies device-shutdown. The device is still running.",
  // Close could not verify the claim the stop would run under, so it asked for nothing.
  'claim-lost': () =>
    "This session's open booted this device, but close could not verify its device claim and did not request a stop.",
  // #4585: the stop was owed to the process this open launched; it is gone, so whatever answers
  // the serial now is somebody else's device and stopping it would stop a boot this session never caused.
  'launched-process-gone': () =>
    "This session's open booted this device, but its emulator process has changed, so close did not request a stop. The device is still running.",
  // #4585: close could not establish whether its own launched process still runs.
  'launched-process-unverified': (session) =>
    session.androidLaunchIdentity
      ? "This session's open booted this device, but close could not verify its emulator process identity, so it did not request a stop and left the device as it found it."
      : "This session's open booted this device, but open recorded no emulator process identity, so close did not request a stop and left the device as it found it.",
  // #4791: the platform's own boot step said it never booted the device, so whatever runs is
  // somebody else's boot and close leaves it running.
  [CLOSE_BOOT_OWNER_UNVERIFIED_REASONS.bootOwnerUnverified.reason]: () =>
    `This session's open found this device stopped, but reported ${CLOSE_BOOT_OWNER_UNVERIFIED_REASONS.bootOwnerUnverified.reason}: its own boot step never booted the device, so close did not request a stop. The device is still running.`,
};

function buildCloseSuccessResponse(params: {
  session: SessionState;
  repair: Extract<RepairClosePreparation, { repairArmed: boolean }>;
  requestedSaveScript: boolean;
  shutdownResult: TargetShutdownResult | undefined;
  providerData: Record<string, unknown> | undefined;
  implicitShutdownWithheld?: ImplicitShutdownWithheldReason;
  shutdownStopUnconfirmed: boolean;
}): DaemonResponse {
  const {
    session,
    repair,
    requestedSaveScript,
    shutdownResult,
    providerData,
    implicitShutdownWithheld,
    shutdownStopUnconfirmed,
  } = params;
  if (repair.aborted && requestedSaveScript) {
    return {
      ok: false,
      error: {
        code: 'COMMAND_FAILED',
        message: 'The repair was aborted and no script was written.',
        hint: 'Recovery: replay --from <n> --plan-digest <digest> before closing.',
        details: { session: session.name },
      },
    };
  }
  // ADR 0012 decision 6 (BLOCKER 2a): positively report the committed healed
  // artifact path so the agent learns the repair published (and where) without
  // an extra round-trip.
  const savedScript = repair.healedScriptPath ? { savedScript: repair.healedScriptPath } : {};
  const provider = providerData ? { provider: providerData } : {};
  const text = `Closed: ${session.name}`;
  const data: Record<string, unknown> = shutdownResult
    ? withSuccessText(
        { session: session.name, shutdown: shutdownResult, ...savedScript, ...provider },
        text,
      )
    : { session: session.name, ...successText(text), ...savedScript, ...provider };
  if (implicitShutdownWithheld) {
    appendResponseWarning(
      data,
      IMPLICIT_SHUTDOWN_WITHHELD_WARNINGS[implicitShutdownWithheld](session),
    );
  }
  if (shutdownStopUnconfirmed) {
    appendResponseWarning(
      data,
      'Close asked this device to stop, but could not confirm that its emulator process exited. The device may still be running.',
    );
  }
  return { ok: true, data };
}

async function closeAppWithoutEndingSession(params: {
  req: DaemonRequest;
  session: SessionState;
  logPath: string;
  lifecycle: CloseRuntime;
  app: string;
}): Promise<DaemonResponse> {
  const { req, session, logPath, lifecycle, app } = params;
  const platformCloseError = await dispatchTargetedPlatformClose({
    req,
    session,
    logPath,
    lifecycle,
    // The app-only close always carries an explicit app positional, which the hold never
    // consults, so it answers the required field with the bare-close default: no hold.
    parentNamesSessionApp: false,
  });
  if (platformCloseError) throw platformCloseError;
  return {
    ok: true,
    data: {
      app,
      ...successText(`Closed: ${app}`),
    },
  };
}

type AbandonedClaimRelease = Readonly<{
  req: DaemonRequest;
  sessionName: string;
  env: EnvMap;
  sessionStore: SessionStore;
  retainDeviceExecutionLock?: (deviceId: string) => Promise<void>;
}>;

/** Answers a close whose explicitly named session does not exist but left abandoned claims. */
async function releaseAbandonedClaimsOfSession(
  params: AbandonedClaimRelease,
): Promise<DaemonResponse | undefined> {
  const { req, sessionName } = params;
  if (!namesSessionExplicitly(req)) return undefined;
  // A script or a shutdown needs the session this address no longer has.
  if (req.positionals?.length || req.flags?.shutdown || req.flags?.saveScript) return undefined;
  const { platform, device, udid, serial } = req.flags ?? {};
  if (!(await releaseAbandonedClaims(params, { platform, device }, udid ?? serial)))
    return undefined;
  const session = callerSessionName(req, sessionName);
  return { ok: true, data: { session, ...successText(`Closed: ${session}`) } };
}

/**
 * Clears the claims a failed open left in this daemon under this session name. The device lock is
 * waited for first, so an operation that may still reach the device keeps its fence. `deviceId`
 * names one claim exactly: a host and its app devices hold separate claims.
 */
async function releaseAbandonedClaims(
  params: AbandonedClaimRelease,
  selectors: Pick<DeviceClaimSelectors, 'platform' | 'device'>,
  deviceId: string | undefined,
): Promise<boolean> {
  const { req, sessionName, env, sessionStore, retainDeviceExecutionLock } = params;
  if (!retainDeviceExecutionLock) return false;
  const claims = findAbandonedDeviceClaims({
    session: sessionName,
    stateDir: sessionStore.resolveDaemonStateDir(),
    selectors,
    env,
  }).filter(
    (claim) =>
      (deviceId === undefined || claim.device.id === deviceId) &&
      claimOwnerVisible(req, sessionStore, claim),
  );
  let released = false;
  for (const claim of claims) {
    await retainDeviceExecutionLock(claim.device.id);
    // The token names this abandoned record alone: a newer open writes a token of its own.
    if ((await clearDeviceClaim(ownershipFromClaim(claim), env)) === 'deleted') released = true;
  }
  return released;
}

async function closeWithoutSession(params: {
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  env: EnvMap;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}): Promise<DaemonResponse> {
  const { req, sessionName, logPath, env, inspectFacts, bindDevice, platformServices } = params;
  const { requireNamedSessionHoldsDevice } =
    await import('../../../core/explicit-session-resolution.ts');
  requireNamedSessionHoldsDevice({ req, sessionAddress: sessionName, session: undefined });
  if (!req.positionals || req.positionals.length === 0)
    return errorResponse('SESSION_NOT_FOUND', 'No active session');
  const device = await resolveCommandDevice({
    session: undefined,
    req,
    env,
    platformServices,
  });
  const admission = await admitCloseRuntime({
    device,
    clearRuntimeHints: false,
    inspectFacts,
    bindDevice,
    platformServices,
  });
  if (admission.type === 'response') return admission.response;
  await admission.runtime.operations.closeApplication({
    positionals: req.positionals,
    outPath: req.flags?.out,
    surface: 'app',
    ensureReady: true,
    ...(req.internal?.killApp === true ? { mode: 'kill' as const } : {}),
    execution: applicationLifecycleExecutionFromRequest(req, logPath),
  });
  return {
    ok: true,
    data: {
      app: req.positionals[0],
      ...successText(`Closed: ${req.positionals[0]}`),
    },
  };
}
