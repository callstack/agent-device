import type { AccessibilityAuditRuntimeOperations } from '@agent-device/contracts/capture';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from './platform-services.ts';
import type { RuntimeOperationFact } from '@agent-device/contracts/platform-runtime';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import {
  type SelectorCaptureRuntimePlan,
  type SnapshotRuntimePlan,
  resolveSnapshotRuntimePlan,
} from '@agent-device/contracts/platform-runtime-operations';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
  SnapshotRuntimeOperations,
} from '@agent-device/contracts/snapshot-runtime';
import { buildIosOpenCommandHint, formatIosOpenFirstMessage } from './ios-app-session-hint.ts';
import { buildRuntimeCaptureInput } from './snapshot-runtime-capture-input.ts';
import {
  ensureBoundDeviceReady,
  type BindDeviceRuntime,
  type InspectDeviceRuntimeFacts,
} from './request-runtime-binding.ts';
import type { PlatformResourceCleanup } from './platform-resource-cleanup.ts';
import { SessionStore } from './session-store.ts';
import { createPlatformRequestScope } from './platform-request-scope.ts';
import type { DaemonRequest } from './daemon-request.ts';
import type { SessionRef, SessionState } from './session-state.ts';
import {
  admitRuntimePlan,
  requireRuntimeBinding,
  requireRuntimeFacts,
  unavailableRuntimeOperationResponse,
  unwrapAdmittedRuntimePlan,
  type AdmittedRuntimePlan,
} from './session-runtime-admission.ts';
import { resolveSnapshotScope } from './snapshot-capture.ts';
import { isOutdatedObservation } from './ref-frame.ts';
import { getActiveAndroidSnapshotFreshness } from './session-snapshot-freshness.ts';
import { isPostGestureStabilizationPending } from './deferred-interaction-outcome.ts';
import { resolveSessionDevice } from './snapshot-session.ts';
import {
  selectElementTextOperation,
  selectFindMutatingOperations,
  selectWaitObservationOperations,
  type BoundElementRead,
  type BoundNativeTextRead,
  type BoundSelectorQuery,
} from './selector-operation-binding.ts';
import { errorResponse } from '@agent-device/kernel/contracts';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { isHandheldAppleDevice } from '@agent-device/kernel/device';

const SNAPSHOT_SESSION_REASONS = {
  // The iOS command needs an active app session on the target device; run `open` first.
  iosAppSessionRequired: { reason: 'ios_app_session_required' },
  // Android observation requires an ADB runtime; a provider-owned runtime cannot serve it.
  androidObservationRequiresAdb: { reason: 'android_observe_only_adb_required' },
} as const satisfies ReasonTable<'snapshot capture'>;

/**
 * A snapshot-first attach (#5483): the capture reads whichever app the platform proves owns the
 * screen, and the session binds that app with `attached` provenance in the same publication as the
 * snapshot. The caller holds the device's open admission, lock and claim for the whole attempt.
 */
export type SnapshotFirstAttach = Readonly<{
  /**
   * `provenApp` is the app the capture proved; `committed` is set once the session publication
   * bound it, after which the session owns the claim.
   */
  state: { provenApp?: string; committed: boolean };
  /** Commits the proven app and the claim to the pinned existing session, in one update. */
  commitToExistingSession(ref: SessionRef, appBundleId: string): SessionState;
  /** Binds the proven app, `attached` provenance and the claim to a new session's draft. */
  attachToNewSession(draft: SessionState, appBundleId: string): SessionState;
}>;

export type SnapshotRuntimeRouteParams = {
  /** Builds the command surface this request's snapshot runtime executes through. */
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  sessionName: string;
  sessionRef?: SessionRef;
  logPath: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  platformResourceCleanup?: PlatformResourceCleanup;
  /**
   * The session and device this request already resolved, so the capture resolves no other. An
   * attach always carries the pair it claimed.
   */
  resolvedSubject?: SnapshotSubject;
  attach?: SnapshotFirstAttach;
};

/** A request's resolved session (if any) and device. */
export type SnapshotSubject = Readonly<{
  ref: SessionRef | undefined;
  device: SessionState['device'];
}>;

type ResolvedSnapshotCaptureRuntime =
  | Readonly<{
      ok: true;
      ref: SessionRef | undefined;
      session: SessionState | undefined;
      device: SessionState['device'];
      snapshotScope: string | undefined;
      captureSnapshot: (options?: { includeRects?: boolean }) => Promise<SnapshotResult>;
      accessibilityAudit?: AccessibilityAuditRuntimeOperations['accessibilityAudit'];
      keyboardEnterServed?: true;
      keyboardDismissServed?: true;
    }>
  | Readonly<{ ok: false; response: DaemonResponse }>;

/** A capture operation parametrized by intent, so a polling caller can capture repeatedly
 * under the one binding it was admitted for. */
export type BoundSnapshotCapture = (input: CaptureSnapshotInput) => Promise<SnapshotResult>;

/** The owner's live element read, when its facts advertise one. */
export type AdmittedSnapshotCapture =
  | Readonly<{
      ok: true;
      capture: BoundSnapshotCapture;
      accessibilityAudit?: AccessibilityAuditRuntimeOperations['accessibilityAudit'];
      /** The admitted owner serves `keyboardEnter`; present only for `snapshot`/`diff` plans. */
      keyboardEnterServed?: true;
      /** The admitted owner serves `keyboardDismiss`; present only for `snapshot`/`diff` plans. */
      keyboardDismissServed?: true;
      /**
       * The owner's live element read, present only when the caller's plan declared it preferred
       * and the admitted owner advertised it. `snapshot`/`diff` plans declare no read, so this is
       * simply absent for them — the member is additive and they are unchanged.
       */
      readTextAtPoint?: BoundElementRead;
      /** A fact-conditional native text observation, present when the owner advertises it. */
      findText?: BoundNativeTextRead;
      /** A fact-conditional one-sided simple-selector observation. */
      /** find's directly-executed mutating legs, present for the find-focus / find-type plans. */
      focusPoint?: (
        input: import('@agent-device/contracts/focus-runtime').FocusPointInput,
      ) => Promise<void>;
      typeText?: (
        input: import('@agent-device/contracts/type-text-runtime').TypeTextInput,
      ) => Promise<import('@agent-device/contracts/interactor-types').TypeTextBackendResult | void>;
      /** The find-focus / find-type plans' conditional live selector read (#1542 rescue). */
      querySelector?: BoundSelectorQuery;
    }>
  | Readonly<{ ok: false; response: DaemonResponse }>;

/**
 * The ONE admit-then-bind path for every request-bound snapshot capture (ADR 0019 §9):
 * side-effect-free facts inspection, refusal before any binding, then exactly one bind on
 * the admitted device. `snapshot`/`diff` supply the four-way custom-actions plan and the
 * selector family the active-app plan; a new consumer supplies a plan and a command name.
 * The session is named, not carried: this path binds a device, and the name is all its refusal
 * wording needs.
 */
export async function admitAndBindSnapshotCapture(
  params: Readonly<{
    command: string;
    device: SessionState['device'];
    /** The SessionRef address of the request's session, used in printed recovery commands. */
    sessionAddress: string | undefined;
    plan: SnapshotRuntimePlan | SelectorCaptureRuntimePlan;
    inspectFacts?: InspectDeviceRuntimeFacts;
    platformServices: DaemonPlatformServices;
    bindDevice?: BindDeviceRuntime;
    readinessScope?: PlatformRequestScope;
  }>,
): Promise<AdmittedSnapshotCapture> {
  const { command, device, sessionAddress, plan } = params;
  const admission = await admitRuntimePlan({ device, plan, inspectFacts: params.inspectFacts });
  if (!admission.admitted) {
    return {
      ok: false,
      response: await snapshotPlanUnavailableResponse({
        operation: admission.operation,
        fact: admission.fact,
        sessionAddress,
        device,
        command,
        platformServices: params.platformServices,
      }),
    };
  }
  const bound = await bindSnapshotCaptureRuntime(
    params.bindDevice,
    admission,
    params.readinessScope,
    params.platformServices,
  );
  return Object.freeze({
    ok: true,
    capture: async (input: CaptureSnapshotInput) => await bound.captureSnapshot(input),
    ...snapshotCaptureCapabilities(bound),
    ...(bound.readTextAtPoint ? { readTextAtPoint: bound.readTextAtPoint } : {}),
    ...(bound.findText ? { findText: bound.findText } : {}),
    ...(bound.focusPoint ? { focusPoint: bound.focusPoint } : {}),
    ...(bound.typeText ? { typeText: bound.typeText } : {}),
    ...(bound.querySelector ? { querySelector: bound.querySelector } : {}),
  });
}

function snapshotCaptureCapabilities(
  bound: Pick<
    Extract<AdmittedSnapshotCapture, { ok: true }>,
    'accessibilityAudit' | 'keyboardEnterServed' | 'keyboardDismissServed'
  >,
) {
  return {
    ...(bound.accessibilityAudit ? { accessibilityAudit: bound.accessibilityAudit } : {}),
    ...(bound.keyboardEnterServed ? { keyboardEnterServed: true as const } : {}),
    ...(bound.keyboardDismissServed ? { keyboardDismissServed: true as const } : {}),
  };
}

const ANDROID_SNAPSHOT_IDLE_GAP_MS = 500;

function canUseShortAndroidSnapshotIdleWait(session: SessionState | undefined): boolean {
  return (
    session?.device.platform === 'android' &&
    session.snapshot !== undefined &&
    !isOutdatedObservation(session.snapshot) &&
    Date.now() - session.snapshot.createdAt >= ANDROID_SNAPSHOT_IDLE_GAP_MS &&
    !getActiveAndroidSnapshotFreshness(session) &&
    !isPostGestureStabilizationPending(session)
  );
}

/** Whether a session binds an app or an iOS SpringBoard target for snapshot/selector plans. */
export function hasActiveSessionTarget(
  session: Readonly<{ appBundleId?: string; surface?: SessionState['surface'] }> | undefined,
): boolean {
  return session?.appBundleId !== undefined || session?.surface === 'springboard';
}

/** Resolves one plan, inspects its owner facts once, then returns one bound capture closure. */
export async function resolveBoundSnapshotCaptureRuntime(
  params: SnapshotRuntimeRouteParams,
  command: 'snapshot' | 'diff' | 'audit',
): Promise<ResolvedSnapshotCaptureRuntime> {
  const { req } = params;
  const observation = req.internal?.snapshotObservation;
  observation?.assertCurrent();
  const { ref, session, device } = await resolveCaptureSubject(params);
  assertObserveOnlyAdmitted(req, command, device, session);
  const resolvedScope = resolveSnapshotScope(req.flags?.snapshotScope, session);
  if (!resolvedScope.ok) return { ok: false, response: resolvedScope };

  const inspectFacts = observation
    ? async (selected: SessionState['device']) => {
        const inspect = requireRuntimeFacts(params.inspectFacts);
        const facts = await inspect(selected);
        if (facts.device.providerMode === 'provider-runtime') {
          throw new AppError(
            'UNSUPPORTED_OPERATION',
            'Android observation requires an ADB device.',
            {
              reason: SNAPSHOT_SESSION_REASONS.androidObservationRequiresAdb.reason,
            },
          );
        }
        return facts;
      }
    : params.inspectFacts;
  const bound = await admitAndBindSnapshotCapture({
    command,
    device,
    sessionAddress: ref?.address,
    plan: resolveSnapshotRuntimePlan({
      customActions: req.flags?.snapshotCustomActions === true,
      audit: command === 'audit',
      hasActiveApp: hasActiveSessionTarget(session) || params.attach !== undefined,
    }),
    inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
    // An attach never runs device readiness, which may boot: it reads only a booted simulator.
    readinessScope: session || params.attach ? undefined : createPlatformRequestScope(req),
  });
  if (!bound.ok) return bound;

  const builtCaptureInput = buildRuntimeCaptureInput({
    flags: observation ? { ...req.flags, snapshotObserveOnly: undefined } : req.flags,
    logPath: params.logPath,
    meta: req.meta,
    session,
    snapshotScope: resolvedScope.scope,
  });
  // An attach names no app: the platform captures whichever app it proves owns the screen.
  const captureInput = params.attach
    ? {
        ...builtCaptureInput,
        options: {
          ...builtCaptureInput.options,
          appBundleId: undefined,
          attachForegroundOwner: true as const,
        },
      }
    : builtCaptureInput;
  return Object.freeze({
    ok: true,
    ref,
    session,
    device,
    snapshotScope: resolvedScope.scope,
    ...snapshotCaptureCapabilities(bound),
    captureSnapshot: async (options) => {
      observation?.assertCurrent();
      const input =
        options === undefined
          ? captureInput
          : { ...captureInput, options: { ...captureInput.options, ...options } };
      const captured = await bound.capture(
        canUseShortAndroidSnapshotIdleWait(session)
          ? { ...input, options: { ...input.options, captureBasis: 'unchanged-since-observation' } }
          : input,
      );
      observation?.assertCurrent();
      return captured;
    },
  });
}

function assertObserveOnlyAdmitted(
  req: DaemonRequest,
  command: 'snapshot' | 'diff' | 'audit',
  device: SessionState['device'],
  session: SessionState | undefined,
): void {
  if (req.flags?.snapshotObserveOnly !== true) return;
  if (command === 'snapshot' && req.internal?.snapshotObservation) return;
  if (command === 'snapshot' && isHandheldAppleDevice(device) && session?.appBundleId) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'observe-only snapshot requires admitted Android ADB observation or an iOS or iPadOS app session.',
  );
}

/** The session and device a capture reads: an observation's, an already-resolved pair, or the request's. */
async function resolveCaptureSubject(params: SnapshotRuntimeRouteParams) {
  const observation = params.req.internal?.snapshotObservation;
  if (observation) return { ref: undefined, session: undefined, device: observation.device };
  const subject = params.resolvedSubject;
  if (subject) {
    const ref = subject.ref && params.sessionStore.refresh(subject.ref);
    return { ref, session: ref?.session, device: subject.device };
  }
  return await resolveSessionDevice(
    params.sessionStore,
    params.sessionName,
    params.req,
    params.sessionRef,
  );
}

/**
 * Binds a plan that the caller already admitted, and keeps only its capture operation. For a caller
 * that owns its refusal path — an optional capture whose refusal degrades an observation instead of
 * failing a command — this is the half of `admitAndBindSnapshotCapture` that carries no
 * command-facing refusal wording, and so spends none of the host probes that wording builds. A
 * caller with a session, or one that owes a readiness check, uses the full form instead.
 */
export async function bindAdmittedSnapshotCapture(
  params: Readonly<{
    admission: AdmittedRuntimePlan<SnapshotRuntimePlan | SelectorCaptureRuntimePlan>;
    bindDevice?: BindDeviceRuntime;
    platformServices: DaemonPlatformServices;
  }>,
): Promise<BoundSnapshotCapture> {
  const bound = await bindSnapshotCaptureRuntime(
    params.bindDevice,
    params.admission,
    undefined,
    params.platformServices,
  );
  return async (input: CaptureSnapshotInput) => await bound.captureSnapshot(input);
}

/**
 * Binds only an admitted plan, on the device it was admitted for: the token is minted by
 * `admitRuntimePlan` alone and unwrapped by exact identity, so nothing that was not admitted —
 * a bare plan, a separate device, a look-alike or Proxy — can reach the capture operations.
 */
async function bindSnapshotCaptureRuntime(
  bindDevice: BindDeviceRuntime | undefined,
  admission: AdmittedRuntimePlan<SnapshotRuntimePlan | SelectorCaptureRuntimePlan>,
  readinessScope: PlatformRequestScope | undefined,
  platformServices: DaemonPlatformServices,
): Promise<
  Readonly<{
    captureSnapshot(input: CaptureSnapshotInput): Promise<SnapshotResult>;
    accessibilityAudit?: AccessibilityAuditRuntimeOperations['accessibilityAudit'];
    keyboardEnterServed?: true;
    keyboardDismissServed?: true;
    readTextAtPoint?: BoundElementRead;
    findText?: BoundNativeTextRead;
    focusPoint?: (
      input: import('@agent-device/contracts/focus-runtime').FocusPointInput,
    ) => Promise<void>;
    typeText?: (
      input: import('@agent-device/contracts/type-text-runtime').TypeTextInput,
    ) => Promise<import('@agent-device/contracts/interactor-types').TypeTextBackendResult | void>;
    querySelector?: BoundSelectorQuery;
  }>
> {
  const bind = requireRuntimeBinding(bindDevice);
  const bindReady: BindDeviceRuntime = async (device, use) => {
    const runtime = await bind(device, use);
    if (readinessScope) {
      await ensureBoundDeviceReady(runtime, platformServices, readinessScope);
    }
    return runtime;
  };
  const { device, plan } = unwrapAdmittedRuntimePlan(admission);
  // One switch, one set of operation selectors. The selector arms reuse the SAME
  // `selectActiveAppSnapshot` / `selectSnapshotWithoutActiveApp` the snapshot arms use and only
  // add selector operation projection; the discriminants differ solely so the compiler can narrow
  // `plan.use` per family. No parallel plan-to-operation dispatch is introduced.
  switch (plan.kind) {
    case 'audit-active-app': {
      const runtime = await bindReady(device, plan.use);
      return {
        ...selectActiveAppSnapshot(runtime),
        accessibilityAudit: runtime.operations.accessibilityAudit,
      };
    }
    case 'audit-without-active-app': {
      const runtime = await bindReady(device, plan.use);
      return {
        ...selectSnapshotWithoutActiveApp(runtime),
        accessibilityAudit: runtime.operations.accessibilityAudit,
      };
    }
    case 'active-app': {
      const runtime = await bindReady(device, plan.use);
      return { ...selectActiveAppSnapshot(runtime), ...selectKeyboardRoutesServed(runtime) };
    }
    case 'selector-active-app': {
      return await bindActiveAppSelectorRuntime(bindReady, device, plan);
    }
    case 'custom-actions-active-app': {
      const runtime = await bindReady(device, plan.use);
      return { ...selectCustomActionsSnapshot(runtime), ...selectKeyboardRoutesServed(runtime) };
    }
    case 'without-active-app': {
      const runtime = await bindReady(device, plan.use);
      return { ...selectSnapshotWithoutActiveApp(runtime), ...selectKeyboardRoutesServed(runtime) };
    }
    case 'selector-without-active-app': {
      return await bindSelectorRuntimeWithoutActiveApp(bindReady, device, plan);
    }
    case 'custom-actions-without-active-app': {
      const runtime = await bindReady(device, plan.use);
      return { ...selectCustomActionsSnapshot(runtime), ...selectKeyboardRoutesServed(runtime) };
    }
  }
}

type ActiveAppSelectorRuntimePlan = Extract<
  SelectorCaptureRuntimePlan,
  { kind: 'selector-active-app' }
>;

async function bindActiveAppSelectorRuntime(
  bind: BindDeviceRuntime,
  device: SessionState['device'],
  plan: ActiveAppSelectorRuntimePlan,
) {
  switch (plan.intent) {
    case 'capture-only': {
      const runtime = await bind(device, plan.use);
      return selectActiveAppSnapshot(runtime);
    }
    case 'element-text': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectActiveAppSnapshot(runtime),
        ...selectElementTextOperation(runtime),
      };
    }
    case 'wait-observation': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectActiveAppSnapshot(runtime),
        ...selectWaitObservationOperations(runtime),
      };
    }
    case 'find-focus': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectActiveAppSnapshot(runtime),
        ...selectFindMutatingOperations(runtime),
      };
    }
    case 'find-type': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectActiveAppSnapshot(runtime),
        ...selectFindMutatingOperations(runtime),
      };
    }
  }
}

type SelectorRuntimePlanWithoutActiveApp = Extract<
  SelectorCaptureRuntimePlan,
  { kind: 'selector-without-active-app' }
>;

async function bindSelectorRuntimeWithoutActiveApp(
  bind: BindDeviceRuntime,
  device: SessionState['device'],
  plan: SelectorRuntimePlanWithoutActiveApp,
) {
  switch (plan.intent) {
    case 'capture-only': {
      const runtime = await bind(device, plan.use);
      return selectSnapshotWithoutActiveApp(runtime);
    }
    case 'element-text': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectSnapshotWithoutActiveApp(runtime),
        ...selectElementTextOperation(runtime),
      };
    }
    case 'wait-observation': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectSnapshotWithoutActiveApp(runtime),
        ...selectWaitObservationOperations(runtime),
      };
    }
    case 'find-focus': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectSnapshotWithoutActiveApp(runtime),
        ...selectFindMutatingOperations(runtime),
      };
    }
    case 'find-type': {
      const runtime = await bind(device, plan.use);
      return {
        ...selectSnapshotWithoutActiveApp(runtime),
        ...selectFindMutatingOperations(runtime),
      };
    }
  }
}

type BoundSnapshotOperation<Operation extends keyof SnapshotRuntimeOperations> = Readonly<{
  operations: Readonly<Pick<SnapshotRuntimeOperations, Operation>>;
}>;

function selectActiveAppSnapshot(runtime: BoundSnapshotOperation<'captureSnapshot'>) {
  return Object.freeze({
    captureSnapshot: async (input: CaptureSnapshotInput) =>
      await runtime.operations.captureSnapshot(input),
  });
}

function selectCustomActionsSnapshot(
  runtime: BoundSnapshotOperation<'captureSnapshotWithCustomActions'>,
) {
  return Object.freeze({
    captureSnapshot: async (input: CaptureSnapshotInput) =>
      await runtime.operations.captureSnapshotWithCustomActions(input),
  });
}

function selectSnapshotWithoutActiveApp(
  runtime: BoundSnapshotOperation<'captureSnapshotWithoutActiveApp'>,
) {
  return Object.freeze({
    captureSnapshot: async (input: CaptureSnapshotInput) =>
      await runtime.operations.captureSnapshotWithoutActiveApp(input),
  });
}

/**
 * The fact-conditional `keyboardEnter` and `keyboardDismiss` of a snapshot use: each is bound only
 * when the owner serves it.
 */
function selectKeyboardRoutesServed(
  runtime: Readonly<{
    operations: Readonly<{ keyboardEnter?: unknown; keyboardDismiss?: unknown }>;
  }>,
): { keyboardEnterServed?: true; keyboardDismissServed?: true } {
  return {
    ...(runtime.operations.keyboardEnter ? { keyboardEnterServed: true as const } : {}),
    ...(runtime.operations.keyboardDismiss ? { keyboardDismissServed: true as const } : {}),
  };
}

type SnapshotPlanUnavailableParams = {
  operation: (SnapshotRuntimePlan | SelectorCaptureRuntimePlan)['use']['required'][number];
  fact: RuntimeOperationFact;
  sessionAddress: string | undefined;
  device: SessionState['device'];
  command: string;
  platformServices: DaemonPlatformServices;
};

async function snapshotPlanUnavailableResponse(
  params: SnapshotPlanUnavailableParams,
): Promise<DaemonResponse> {
  // find's combined plans add the mutating-leg operations: their refusal is the same
  // owner-fact wording every runtime admission produces, not the session hint below.
  if (
    params.operation === 'captureSnapshot' ||
    params.operation === 'focusPoint' ||
    params.operation === 'typeText'
  ) {
    return unavailableRuntimeOperationResponse(params.command, params.fact)!;
  }
  if (params.operation === 'captureSnapshotWithCustomActions') {
    return snapshotCustomActionsUnavailableResponse(params);
  }
  return await iosAppSessionRequiredResponse(params);
}

/**
 * The refusal of an iOS capture that has no app session on its device. A snapshot-first attach that
 * could not prove the on-screen app answers with this same refusal for the device it pinned.
 */
export async function iosAppSessionRequiredResponse(
  params: Pick<
    SnapshotPlanUnavailableParams,
    'command' | 'device' | 'sessionAddress' | 'platformServices'
  >,
): Promise<DaemonResponse> {
  const openCommandHint = await buildIosOpenCommandHint(
    params.device,
    params.platformServices,
    params.sessionAddress,
  );
  return errorResponse(
    'SESSION_NOT_FOUND',
    formatIosOpenFirstMessage(params.command, params.device, params.sessionAddress),
    {
      reason: SNAPSHOT_SESSION_REASONS.iosAppSessionRequired.reason,
      hint: openCommandHint ?? 'Replace <app> with the bundle id or name of the app under test.',
    },
  );
}

function snapshotCustomActionsUnavailableResponse(
  params: SnapshotPlanUnavailableParams,
): DaemonResponse {
  return errorResponse(
    'UNSUPPORTED_OPERATION',
    `--actions requires an iOS simulator or a physical iPhone or iPad: custom actions are unavailable on this ${params.device.platform}/${params.device.kind} target.`,
    { reason: params.fact.available ? undefined : params.fact.reason },
    {
      hint:
        params.command === 'diff' || params.fact.available || !params.fact.hint
          ? 'Re-run without --actions, or target an iOS simulator or a physical iPhone or iPad.'
          : params.fact.hint,
    },
  );
}
