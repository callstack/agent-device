import type { RuntimeUseStep } from './command-platform-execution.ts';
import type { AccessibilityAuditRuntimeOperations } from './audit.ts';
import type { AppLogRuntimeHost, AppLogRuntimeOperations } from './app-log-runtime.ts';
import type { AppInventoryRuntimeOperations } from './app-inventory-runtime.ts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type {
  AndroidAppDeploymentExecutor,
  AppDeploymentRuntimeOperations,
  AppleAppDeploymentExecutor,
} from './app-deployment-runtime.ts';
import type { AppStateRuntimeOperations } from './app-state-runtime.ts';
import type { NetworkRuntimeHost, NetworkRuntimeOperations } from './network-runtime.ts';
import type { ScreenRecordingRuntimeHost } from './screen-recording-runtime-host.ts';
import type { ScreenRecordingRuntimeOperations } from './screen-recording-runtime.ts';
import type { ScreenshotRuntimeOperations } from './screenshot-runtime.ts';
import type { SnapshotRuntimeHost, SnapshotRuntimeOperations } from './snapshot-runtime.ts';
import type { SelectorObservationRuntimeOperations } from './selector-observation-runtime.ts';
import type { ViewportRuntimeOperations } from './viewport-runtime.ts';
import type { FocusRuntimeOperations } from './focus-runtime.ts';
import type { GestureCommandInput } from './gesture-plan-types.ts';
import type { GestureRuntimeTier } from './gesture-tier.ts';
import type { GestureRuntimeOperations } from './gesture-runtime.ts';
import type { ScrollRuntimeOperations } from './scroll-runtime.ts';
import type { TypeTextRuntimeOperations } from './type-text-runtime.ts';
import type { ElementTextRuntimeOperations } from './element-text-runtime.ts';
import type { BackRuntimeOperations } from './back-runtime.ts';
import type { OrientationRuntimeOperations } from './orientation-runtime.ts';
import type { FoldRuntimeOperations } from './fold-runtime.ts';
import type { TelephonyRuntimeOperations } from './telephony-runtime.ts';
import type { TvRemoteRuntimeOperations } from './tv-remote-runtime.ts';
import type { KeyboardRuntimeOperations } from './keyboard-runtime.ts';
import type { VoiceOverRuntimeOperations } from './voiceover-runtime.ts';
import type { ClipboardRuntimeOperations } from './clipboard-runtime.ts';
import type {
  LockScreenStatusRuntimeOperations,
  SystemButtonRuntimeOperations,
} from './system-button-runtime.ts';
import type { AppEventRuntimeOperations } from './app-event-runtime.ts';
import type { ReadableSetting } from './settings-catalog.ts';
import type { SettingsRuntimeOperations } from './settings-runtime.ts';
import type { AlertRuntimeOperations } from './alert-runtime.ts';
import type { DebugCrashesRuntimeOperations } from './debug-crashes.ts';
import type { AudioProbeRuntimeOperations } from './audio-probe-runtime.ts';
import type { AudioProbeRuntimeHost } from './audio-probe-runtime-host.ts';
import type { PerfRuntimeOperations } from './perf-runtime.ts';
import type { PerfRuntimeHost } from './perf-runtime-host.ts';
import type { TouchRuntimeOperations } from './touch-runtime.ts';
import type {
  DeviceReadinessRuntimeHost,
  DeviceReadinessRuntimeOperations,
} from './device-readiness-runtime.ts';
import type {
  DeviceShutdownRuntimeHost,
  DeviceShutdownRuntimeOperations,
} from './device-shutdown-runtime.ts';
import type {
  AndroidApplicationTools,
  AppleApplicationTools,
  ApplicationLifecycleResourceLifecycle,
  ApplicationLifecycleRuntimeOperations,
  LocalApplicationInteractorHost,
} from './application-lifecycle-runtime.ts';
import {
  type DeviceRuntimeOwner,
  type RuntimeOwnerRef,
  type RuntimePlatformModule,
} from './platform-runtime.ts';
import { runtimeUse } from './platform-runtime-use.ts';
import type { AndroidToolHost } from './platform-runtime-host.ts';

export type PlatformRuntimeOperations = AccessibilityAuditRuntimeOperations &
  AppLogRuntimeOperations &
  AppInventoryRuntimeOperations &
  AppDeploymentRuntimeOperations &
  AppStateRuntimeOperations &
  NetworkRuntimeOperations &
  ScreenRecordingRuntimeOperations &
  ScreenshotRuntimeOperations &
  SnapshotRuntimeOperations &
  SelectorObservationRuntimeOperations &
  ViewportRuntimeOperations &
  FocusRuntimeOperations &
  GestureRuntimeOperations &
  ScrollRuntimeOperations &
  TypeTextRuntimeOperations &
  ElementTextRuntimeOperations &
  BackRuntimeOperations &
  OrientationRuntimeOperations &
  FoldRuntimeOperations &
  TelephonyRuntimeOperations &
  TvRemoteRuntimeOperations &
  KeyboardRuntimeOperations &
  VoiceOverRuntimeOperations &
  ClipboardRuntimeOperations &
  SystemButtonRuntimeOperations &
  LockScreenStatusRuntimeOperations &
  AppEventRuntimeOperations &
  SettingsRuntimeOperations &
  AlertRuntimeOperations &
  AudioProbeRuntimeOperations &
  PerfRuntimeOperations &
  DebugCrashesRuntimeOperations &
  TouchRuntimeOperations &
  DeviceReadinessRuntimeOperations &
  DeviceShutdownRuntimeOperations &
  ApplicationLifecycleRuntimeOperations;

/**
 * The one neutral runtime-use declaration every command domain shares (ADR 0019 §9): no
 * per-domain currying wrappers. Lives here, next to the concrete `PlatformRuntimeOperations`
 * catalog it closes over, so the generic `runtimeUse` primitive stays independent of this
 * command-domain catalog.
 */
export const defineUse = runtimeUse<PlatformRuntimeOperations>();

export const bootTargetUse = defineUse({ required: ['bootTarget'] });
export const ensureReadyUse = defineUse({ required: ['ensureReady'] });
export const bootTargetHeadlessUse = defineUse({
  required: ['bootTargetHeadless'],
});
export const appsRuntimeUse = defineUse({ required: ['ensureReady', 'listApps'] });
/**
 * `keyboardEnter` and `keyboardDismiss` are CONDITIONAL on every `snapshot`/`diff` capture use
 * (ADR 0019 §2): a text snapshot may fold the software keyboard into one notice only when its owner
 * serves the routes that notice names. Otherwise every key line stays, Return included, as the only
 * way to submit.
 */
export const captureSnapshotUse = defineUse({
  required: ['captureSnapshot'],
  conditional: ['keyboardEnter', 'keyboardDismiss'],
});
export const viewportRuntimeUse = defineUse({ required: ['setViewport'] });
export const focusRuntimeUse = defineUse({ required: ['focusPoint'] });
export const typeTextRuntimeUse = defineUse({ required: ['typeText'] });
export const backRuntimeUse = defineUse({ required: ['back'] });
export const homeRuntimeUse = defineUse({ required: ['home'] });
export function orientationPositionals(step: RuntimeUseStep): readonly string[] {
  const value = step.positionals?.[0] ?? step.input?.['orientation'];
  return typeof value === 'string' ? [value] : [];
}

export const orientationRuntimeUse = defineUse({ required: ['setOrientation'] });
export const orientationUnlockRuntimeUse = defineUse({ required: ['unlockOrientation'] });
export const orientationRuntimePlanUses = Object.freeze([
  orientationRuntimeUse,
  orientationUnlockRuntimeUse,
] as const);
export const foldRuntimeUse = defineUse({ required: ['setFoldPose'] });
export const telephonyRuntimeUse = defineUse({ required: ['sendTelephonyEvent'] });
export const tvRemoteRuntimeUse = defineUse({ required: ['tvRemote'] });
export const voiceOverRuntimeUse = defineUse({ required: ['voiceOver'] });
export const keyboardStatusUse = defineUse({ required: ['keyboardStatus'] });
export const keyboardDismissUse = defineUse({ required: ['keyboardDismiss'] });
export const keyboardEnterUse = defineUse({ required: ['keyboardEnter'] });
export const keyboardPressUse = defineUse({ required: ['keyboardPress'] });
export const appSwitcherRuntimeUse = defineUse({ required: ['appSwitcher'] });
export const actionButtonRuntimeUse = defineUse({ required: ['actionButton'] });
export const shakeRuntimeUse = defineUse({ required: ['shake'] });
// `lock-screen`'s cells: the parsed action names exactly one of them, as a hardware-button name does.
export const lockScreenRuntimeUse = defineUse({ required: ['lockScreen'] });
export const unlockScreenRuntimeUse = defineUse({ required: ['unlockScreen'] });
export const lockScreenStatusRuntimeUse = defineUse({ required: ['lockScreenStatus'] });
export const lockScreenRuntimePlanUses = Object.freeze([
  lockScreenRuntimeUse,
  unlockScreenRuntimeUse,
  lockScreenStatusRuntimeUse,
] as const);
// `hardware-button`'s cells (ADR 0019 §9): the daemon admits and binds exactly the one the parsed
// positional names, never all of them (#3848).
export const volumeUpRuntimeUse = defineUse({ required: ['volumeUp'] });
export const volumeDownRuntimeUse = defineUse({ required: ['volumeDown'] });
export const powerRuntimeUse = defineUse({ required: ['power'] });
export const muteRuntimeUse = defineUse({ required: ['mute'] });
export const sleepRuntimeUse = defineUse({ required: ['sleep'] });
export const wakeRuntimeUse = defineUse({ required: ['wake'] });
export const mediaPlayPauseRuntimeUse = defineUse({ required: ['mediaPlayPause'] });
export const mediaNextRuntimeUse = defineUse({ required: ['mediaNext'] });
export const mediaPreviousRuntimeUse = defineUse({ required: ['mediaPrevious'] });
export const mediaRewindRuntimeUse = defineUse({ required: ['mediaRewind'] });
export const mediaFastForwardRuntimeUse = defineUse({ required: ['mediaFastForward'] });
export const hardwareButtonRuntimePlanUses = Object.freeze([
  volumeUpRuntimeUse,
  volumeDownRuntimeUse,
  powerRuntimeUse,
  muteRuntimeUse,
  sleepRuntimeUse,
  wakeRuntimeUse,
  mediaPlayPauseRuntimeUse,
  mediaNextRuntimeUse,
  mediaPreviousRuntimeUse,
  mediaRewindRuntimeUse,
  mediaFastForwardRuntimeUse,
] as const);
export const appEventRuntimeUse = defineUse({ required: ['triggerAppEvent'] });
export const settingsRuntimeUse = defineUse({ required: ['setSetting'] });
export const settingReadUse = defineUse({ required: ['readSetting'] });
export const alertReadUse = defineUse({ required: ['readAlert'] });
export const alertWaitUse = defineUse({ required: ['awaitAlert'] });
export const alertAcceptUse = defineUse({ required: ['acceptAlert'] });
export const alertDismissUse = defineUse({ required: ['dismissAlert'] });
export const clipboardReadUse = defineUse({ required: ['readClipboard'] });
export const clipboardWriteUse = defineUse({ required: ['writeClipboard'] });
export const perfFramesUse = defineUse({ required: ['perfFrames'] });
export const perfMemorySampleUse = defineUse({ required: ['perfMemorySample'] });
export const perfMemorySnapshotUse = defineUse({ required: ['perfMemorySnapshot'] });
export const perfNativeCaptureStartUse = defineUse({ required: ['perfNativeCaptureStart'] });
export const perfNativeCaptureRecoveryUse = defineUse({
  required: ['perfNativeCaptureReattach', 'perfNativeCaptureCleanup'],
});
export const perfProfileReportUse = defineUse({ required: ['perfProfileReport'] });
export const debugCrashesRuntimeUse = defineUse({ required: ['pullDebugCrashes'] });
export const perfRuntimePlanUses = Object.freeze([
  perfFramesUse,
  perfMemorySampleUse,
  perfMemorySnapshotUse,
  perfNativeCaptureStartUse,
  perfNativeCaptureRecoveryUse,
  perfProfileReportUse,
] as const);
export const tapPointUse = defineUse({ required: ['tapPoint'] });
// `querySelector` is the CONDITIONAL off-screen rescue read (#1542): the acting rows refuse an
// off-screen target from the required capture, and an owner that can answer with a live,
// tree-independent read gets one chance to overturn a false refusal. Both sides are complete:
// an owner without it refuses on the capture's verdict unchanged (ADR 0019 §9 parity), which is
// exactly the pre-rescue behavior every non-Apple owner always had.
export const capturedTapUse = defineUse({
  required: ['captureSnapshot', 'tapPoint'],
  preferred: ['tapRef'],
  conditional: ['tapElementSelector', 'querySelector', 'readTouchReceiver'],
});
export const longPressPointUse = defineUse({ required: ['longPressPoint'] });
export const capturedLongPressUse = defineUse({
  required: ['captureSnapshot', 'longPressPoint'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
export const hoverPointUse = defineUse({ required: ['hoverPoint'] });
export const capturedHoverUse = defineUse({
  required: ['captureSnapshot', 'hoverPoint'],
  preferred: ['hoverRef'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
export const fillPointUse = defineUse({ required: ['fillPoint'] });
export const capturedFillUse = defineUse({
  required: ['captureSnapshot', 'fillPoint'],
  preferred: ['fillRef'],
  conditional: ['querySelector', 'readTouchReceiver'],
});

export const clickRuntimeUses = Object.freeze([tapPointUse, capturedTapUse] as const);
export const pressRuntimeUses = clickRuntimeUses;
export const longPressRuntimeUses = Object.freeze([
  longPressPointUse,
  capturedLongPressUse,
] as const);
export const hoverRuntimeUses = Object.freeze([hoverPointUse, capturedHoverUse] as const);
export const fillRuntimeUses = Object.freeze([fillPointUse, capturedFillUse] as const);

export type TouchRuntimePlan =
  | Readonly<{ kind: 'tap-point'; use: typeof tapPointUse }>
  | Readonly<{ kind: 'captured-tap'; use: typeof capturedTapUse }>
  | Readonly<{
      kind: 'long-press-point';
      use: typeof longPressPointUse;
    }>
  | Readonly<{
      kind: 'captured-long-press';
      use: typeof capturedLongPressUse;
    }>
  | Readonly<{ kind: 'hover-point'; use: typeof hoverPointUse }>
  | Readonly<{
      kind: 'captured-hover';
      use: typeof capturedHoverUse;
    }>
  | Readonly<{ kind: 'fill-point'; use: typeof fillPointUse }>
  | Readonly<{ kind: 'captured-fill'; use: typeof capturedFillUse }>;

export function resolveTouchRuntimePlan(
  command: 'click' | 'press' | 'fill' | 'longpress' | 'hover',
  requiresCapture: boolean,
): TouchRuntimePlan {
  switch (command) {
    case 'click':
    case 'press':
      return requiresCapture
        ? { kind: 'captured-tap', use: capturedTapUse }
        : { kind: 'tap-point', use: tapPointUse };
    case 'fill':
      return requiresCapture
        ? { kind: 'captured-fill', use: capturedFillUse }
        : { kind: 'fill-point', use: fillPointUse };
    case 'longpress':
      return requiresCapture
        ? { kind: 'captured-long-press', use: capturedLongPressUse }
        : { kind: 'long-press-point', use: longPressPointUse };
    case 'hover':
      return requiresCapture
        ? { kind: 'captured-hover', use: capturedHoverUse }
        : { kind: 'hover-point', use: hoverPointUse };
  }
}

/**
 * The gesture family's action-selected uses (ADR 0019 §9: one bind per handler). A gesture input
 * needs exactly one execution tier, so each tier carries the complete requirement set and the
 * handler binds once — for the whole `swipe --count N` series as much as for one `gesture pinch`.
 *
 * Every tier binds snapshot capture with its action because capture is the fallback when the owner
 * has no direct viewport read. `gestureViewport` remains preferred. `querySelector` is the
 * CONDITIONAL off-screen rescue read the gesture rows' endpoints resolve against (same parity
 * argument as `capturedTapUse`): an owner without it refuses on the capture's verdict unchanged.
 */
const gesturePlanUse = defineUse({
  required: ['performGesturePlan', 'captureSnapshot'],
  preferred: ['gestureViewport'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
const gestureDirectionalFlingUse = defineUse({
  required: ['performDirectionalFlingPlan', 'captureSnapshot'],
  preferred: ['gestureViewport'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
const gestureMultiTouchUse = defineUse({
  required: ['performMultiTouchGesturePlan', 'captureSnapshot'],
  preferred: ['gestureViewport'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
const gestureTargetAuthoredDragUse = defineUse({
  required: ['performTargetAuthoredDrag', 'captureSnapshot'],
  preferred: ['gestureViewport'],
  conditional: ['querySelector', 'readTouchReceiver'],
});

/**
 * Internal replay/test coordinate projection reads the owner's frame before a concrete gesture
 * tier exists. It is its own exact runtime use: requiring a plan tier here would invent an action
 * the caller has not selected, while falling back to the legacy interactor dispatcher would hide
 * device execution behind the replay/test descriptors.
 */
export const gestureViewportRuntimeUse = defineUse({ required: ['gestureViewport'] });

/** The owner's own display density read, for converting dp at the coordinate boundary. */
export const displayDensityRuntimeUse = defineUse({ required: ['readDisplayDensity'] });

/**
 * `scroll <direction>` executes one pass, and the capture that lets it answer with the movement it
 * observed (#2714) is CONDITIONAL — not `preferred`, not `required` (ADR 0019 §2). Not preferred:
 * the observation is what makes the direction tier's answer honest, which is correctness rather
 * than a faster path, and §2 reserves `preferred` for optimizations that never carry correctness.
 * Not required: a runtime that cannot read a screen still scrolls, and `movement: 'unobserved'` —
 * or no movement field at all — is the answer it owes.
 *
 * Both sides are complete. An owner that can capture answers with the movement it saw; an owner that
 * cannot answers exactly the response it answered before, distance and all. `scroll-runtime.test.ts`
 * pins one case per side of that parity.
 */
const scrollDirectionUse = defineUse({
  required: ['scrollDirection'],
  conditional: ['captureSnapshot'],
});
/**
 * Every scroll that verifies between passes: `scroll top`/`scroll bottom` read hidden content at
 * the edge, and `scroll --until <selector>` re-reads the tree to decide whether the target came
 * into view. Both check against that capture rather than a stale session snapshot, so the capture
 * is part of the tier's requirement rather than something discovered mid-run — the retired leaf's
 * "requires snapshot support to verify hidden content before scrolling" refusal, moved to
 * admission. One declaration, because the two tiers admit on identical facts.
 */
const scrollVerifiedPassUse = defineUse({ required: ['scrollDirection', 'captureSnapshot'] });

const gestureUsesByTier = Object.freeze({
  plan: gesturePlanUse,
  'directional-fling': gestureDirectionalFlingUse,
  'multi-touch': gestureMultiTouchUse,
  'target-authored-drag': gestureTargetAuthoredDragUse,
} as const);

/** Every use `gesture` can select between; the descriptor declares the whole set. */
export const gestureRuntimePlanUses = Object.freeze([
  gesturePlanUse,
  gestureDirectionalFlingUse,
  gestureMultiTouchUse,
  gestureTargetAuthoredDragUse,
] as const);

/** Public `swipe` always normalizes to a one-contact coordinate fling. */
export const swipeRuntimePlanUses = Object.freeze([gesturePlanUse] as const);

/** Every use `scroll` can select between. */
export const scrollRuntimePlanUses = Object.freeze([
  scrollDirectionUse,
  scrollVerifiedPassUse,
] as const);

type GesturePlanFor<Tier extends GestureRuntimeTier> = Readonly<{
  tier: Tier;
  operation: GestureTierOperation<Tier>;
  use: (typeof gestureUsesByTier)[Tier];
}>;

type GestureTierOperation<Tier extends GestureRuntimeTier> =
  (typeof gestureUsesByTier)[Tier]['required'][0];

export type GestureRuntimePlan = {
  [Tier in GestureRuntimeTier]: GesturePlanFor<Tier>;
}[GestureRuntimeTier];

/** Selects the one owner-fact-backed gesture plan a normalized gesture input needs. */
/** Pinch, rotate, transform, an explicit two-pointer pan, and a multi-finger tap hold several contacts. */
function isMultiTouchGesture(input: Exclude<GestureCommandInput, { intent: 'drag' }>): boolean {
  if (input.intent === 'pan') return ('pointerCount' in input ? input.pointerCount : 1) === 2;
  return (
    input.intent === 'pinch' ||
    input.intent === 'rotate' ||
    input.intent === 'transform' ||
    input.intent === 'tap'
  );
}

/** Selects the one tier a gesture input needs, so its handler binds exactly once (ADR 0019 §9). */
function gestureRuntimeTier(input: GestureCommandInput): GestureRuntimeTier {
  if (input.intent === 'drag') return 'target-authored-drag';
  // A held pan carries its hold only in intermediate plan samples; endpoint-only plan lowering
  // drops them, so admit it through the tier whose fact promises hold-preserving execution and let
  // backends without that fact refuse before dispatch.
  if (input.intent === 'pan' && (input.holdMs ?? 0) > 0) return 'target-authored-drag';
  // An authored path lives in its intermediate samples for the same reason.
  if (input.intent === 'path') return 'target-authored-drag';
  if (isMultiTouchGesture(input)) return 'multi-touch';
  // A direction-authored fling carries speed semantics a coordinate fling does not, which is the
  // one thing the Linux drag primitive cannot reproduce.
  if (input.intent === 'fling' && 'direction' in input) return 'directional-fling';
  return 'plan';
}

export function resolveGestureRuntimePlan(input: GestureCommandInput): GestureRuntimePlan {
  const tier = gestureRuntimeTier(input);
  switch (tier) {
    case 'plan':
      return gesturePlan(tier);
    case 'directional-fling':
      return gesturePlan(tier);
    case 'multi-touch':
      return gesturePlan(tier);
    case 'target-authored-drag':
      return gesturePlan(tier);
  }
}

function gesturePlan<const Tier extends GestureRuntimeTier>(tier: Tier): GesturePlanFor<Tier> {
  const use = gestureUsesByTier[tier];
  return Object.freeze({
    tier,
    operation: use.required[0] as GestureTierOperation<Tier>,
    use,
  });
}

/**
 * The edge travels WITH the discriminant so a caller that narrows to `edge` also has the edge
 * itself — that is what lets its execution closure be typed on a binding whose `captureSnapshot`
 * is non-optional, instead of widening both branches and re-proving the capture at runtime.
 */
export type ScrollRuntimePlan =
  | Readonly<{ kind: 'direction'; use: typeof scrollDirectionUse }>
  | Readonly<{ kind: 'edge'; edge: 'top' | 'bottom'; use: typeof scrollVerifiedPassUse }>
  | Readonly<{ kind: 'refresh'; use: typeof scrollVerifiedPassUse }>
  | Readonly<{ kind: 'until'; until: string; use: typeof scrollVerifiedPassUse }>;

/**
 * `scroll top`/`scroll bottom` verify between passes, `scroll --until` re-reads the tree between
 * passes to check its selector, and every other scroll executes one pass. The edge directions carry
 * their own stop condition, so pairing them with `--until` names two, which the caller rejects
 * before this resolves.
 */
export function resolveScrollRuntimePlan(
  input: Readonly<{ edge?: 'top' | 'bottom'; until?: string; refresh?: boolean }>,
): ScrollRuntimePlan {
  // `scroll refresh` reads the top edge off a fresh capture before its one pull.
  if (input.refresh) return Object.freeze({ kind: 'refresh', use: scrollVerifiedPassUse } as const);
  if (input.until !== undefined) {
    return Object.freeze({
      kind: 'until',
      until: input.until,
      use: scrollVerifiedPassUse,
    } as const);
  }
  return input.edge === undefined
    ? Object.freeze({ kind: 'direction', use: scrollDirectionUse } as const)
    : Object.freeze({ kind: 'edge', edge: input.edge, use: scrollVerifiedPassUse } as const);
}
const captureSnapshotWithCustomActionsUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithCustomActions'],
  conditional: ['keyboardEnter', 'keyboardDismiss'],
});
const captureSnapshotWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp'],
  conditional: ['keyboardEnter', 'keyboardDismiss'],
});
const captureSnapshotWithCustomActionsWithoutActiveAppUse = defineUse({
  required: [
    'captureSnapshot',
    'captureSnapshotWithCustomActions',
    'captureSnapshotWithoutActiveApp',
  ],
  conditional: ['keyboardEnter', 'keyboardDismiss'],
});

const selectorCaptureUse = defineUse({
  required: ['captureSnapshot'],
});
const selectorCaptureWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp'],
});

/** `get` and read-only `find` may improve a captured result with a live element read. */
const selectorTextCaptureUse = defineUse({
  required: ['captureSnapshot'],
  preferred: ['readTextAtPoint'],
});
const selectorTextCaptureWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp'],
  preferred: ['readTextAtPoint'],
});

/**
 * Native wait observations are correctness-bearing only for owners that advertise them. They stay
 * out of capture-only and element-text uses so an unrelated command cannot be rejected for a wait
 * operation it never executes (ADR 0019 §2).
 */
const waitSelectorCaptureUse = defineUse({
  required: ['captureSnapshot'],
  conditional: ['findText'],
});
const waitSelectorCaptureWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp'],
  conditional: ['findText'],
});

/**
 * The selector family (`find`, `get`, `is`, `wait`) resolves targets from the plain accessibility
 * capture: it exposes no `--actions` surface, so only the active-app split applies.
 */
export const selectorCaptureRuntimePlanUses = Object.freeze([
  selectorCaptureUse,
  selectorCaptureWithoutActiveAppUse,
] as const);

export const selectorTextCaptureRuntimePlanUses = Object.freeze([
  selectorTextCaptureUse,
  selectorTextCaptureWithoutActiveAppUse,
] as const);

/**
 * `find`'s action-selected mutating uses (ADR 0019 §9: one bind per handler). A mutating find
 * resolves its target from a capture AND executes at most one direct leg, so each action's use
 * carries the complete requirement set and the handler binds exactly once. Click/fill legs
 * re-invoke their own commands, so their use is the plain capture pair. `querySelector` is the same
 * CONDITIONAL off-screen rescue read the captured acting uses declare (#1542), because the focus leg
 * applies the same off-screen rule.
 */
const findFocusCaptureUse = defineUse({
  required: ['captureSnapshot', 'focusPoint'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
const findFocusCaptureWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp', 'focusPoint'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
const findTypeCaptureUse = defineUse({
  required: ['captureSnapshot', 'focusPoint', 'typeText'],
  conditional: ['querySelector', 'readTouchReceiver'],
});
const findTypeCaptureWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp', 'focusPoint', 'typeText'],
  conditional: ['querySelector', 'readTouchReceiver'],
});

/**
 * `find`'s complete use set: the selector-text plans it shares with `get` for its read-only
 * legs, the plain capture pair for target resolution ahead of delegated click/fill, and the
 * action-selected combined uses for the focus and type legs it executes directly.
 */
export const findRuntimePlanUses = Object.freeze([
  selectorTextCaptureUse,
  selectorTextCaptureWithoutActiveAppUse,
  selectorCaptureUse,
  selectorCaptureWithoutActiveAppUse,
  findFocusCaptureUse,
  findFocusCaptureWithoutActiveAppUse,
  findTypeCaptureUse,
  findTypeCaptureWithoutActiveAppUse,
] as const);

export const waitSelectorCaptureRuntimePlanUses = Object.freeze([
  waitSelectorCaptureUse,
  waitSelectorCaptureWithoutActiveAppUse,
] as const);

export const snapshotRuntimePlanUses = Object.freeze([
  captureSnapshotUse,
  captureSnapshotWithCustomActionsUse,
  captureSnapshotWithoutActiveAppUse,
  captureSnapshotWithCustomActionsWithoutActiveAppUse,
] as const);

/**
 * `audit` reports heuristic findings from one capture on every owner. The owner's native
 * accessibility audit is CONDITIONAL (ADR 0019 §2): an owner that advertises it adds its findings
 * to the same answer, and an owner that does not answers with the heuristic findings alone.
 */
const auditUse = defineUse({
  required: ['captureSnapshot'],
  conditional: ['accessibilityAudit'],
});
const auditWithoutActiveAppUse = defineUse({
  required: ['captureSnapshot', 'captureSnapshotWithoutActiveApp'],
  conditional: ['accessibilityAudit'],
});
export const auditRuntimePlanUses = Object.freeze([auditUse, auditWithoutActiveAppUse] as const);

export type SnapshotRuntimePlan =
  | Readonly<{
      kind: 'audit-active-app';
      operation: 'captureSnapshot';
      use: typeof auditUse;
    }>
  | Readonly<{
      kind: 'audit-without-active-app';
      operation: 'captureSnapshotWithoutActiveApp';
      use: typeof auditWithoutActiveAppUse;
    }>
  | Readonly<{
      kind: 'active-app';
      operation: 'captureSnapshot';
      use: typeof captureSnapshotUse;
    }>
  | Readonly<{
      kind: 'custom-actions-active-app';
      operation: 'captureSnapshotWithCustomActions';
      use: typeof captureSnapshotWithCustomActionsUse;
    }>
  | Readonly<{
      kind: 'custom-actions-without-active-app';
      operation: 'captureSnapshotWithCustomActions';
      use: typeof captureSnapshotWithCustomActionsWithoutActiveAppUse;
    }>
  | Readonly<{
      kind: 'without-active-app';
      operation: 'captureSnapshotWithoutActiveApp';
      use: typeof captureSnapshotWithoutActiveAppUse;
    }>;

const selectorUsesByIntent = Object.freeze({
  'capture-only': selectorCaptureRuntimePlanUses,
  'element-text': selectorTextCaptureRuntimePlanUses,
  'wait-observation': waitSelectorCaptureRuntimePlanUses,
  // find's action-selected mutating intents: one combined use per directly-executed leg.
  'find-focus': Object.freeze([findFocusCaptureUse, findFocusCaptureWithoutActiveAppUse] as const),
  'find-type': Object.freeze([findTypeCaptureUse, findTypeCaptureWithoutActiveAppUse] as const),
} as const);

export type SelectorCaptureRuntimeIntent = keyof typeof selectorUsesByIntent;

/**
 * The one action-selected plan `find` binds (ADR 0019 §9): the target capture always, plus the
 * focus leg for `find focus` and the focus+type legs for `find type`. Every other action resolves
 * its target from the capture and delegates or reads; the handler and plan-time consumers share
 * this map so they cannot drift.
 */
export function findRuntimeIntent(
  action: string,
): Extract<SelectorCaptureRuntimeIntent, 'capture-only' | 'find-focus' | 'find-type'> {
  return action === 'focus' ? 'find-focus' : action === 'type' ? 'find-type' : 'capture-only';
}

/**
 * Same two `kind`s the snapshot plan uses for this split — deliberately, so capture-only,
 * element-text, and wait-observation callers share one admit-then-bind path.
 */
type SelectorCapturePlanFor<Intent extends SelectorCaptureRuntimeIntent> =
  | Readonly<{
      kind: 'selector-active-app';
      intent: Intent;
      operation: 'captureSnapshot';
      use: (typeof selectorUsesByIntent)[Intent][0];
    }>
  | Readonly<{
      kind: 'selector-without-active-app';
      intent: Intent;
      operation: 'captureSnapshotWithoutActiveApp';
      use: (typeof selectorUsesByIntent)[Intent][1];
    }>;

export type SelectorCaptureRuntimePlan = {
  [Intent in SelectorCaptureRuntimeIntent]: SelectorCapturePlanFor<Intent>;
}[SelectorCaptureRuntimeIntent];

/**
 * The active-app split every selector capture selects from. The selector family exposes no
 * `--actions` surface, so custom actions are outside its declaration.
 */
export function resolveSelectorCaptureRuntimePlan(
  input: Readonly<{
    hasActiveApp: boolean;
    intent: SelectorCaptureRuntimeIntent;
  }>,
): SelectorCaptureRuntimePlan {
  switch (input.intent) {
    case 'capture-only':
      return selectorCapturePlan(
        input.hasActiveApp,
        input.intent,
        selectorUsesByIntent[input.intent],
      );
    case 'element-text':
      return selectorCapturePlan(
        input.hasActiveApp,
        input.intent,
        selectorUsesByIntent[input.intent],
      );
    case 'wait-observation':
      return selectorCapturePlan(
        input.hasActiveApp,
        input.intent,
        selectorUsesByIntent[input.intent],
      );
    case 'find-focus':
      return selectorCapturePlan(
        input.hasActiveApp,
        input.intent,
        selectorUsesByIntent[input.intent],
      );
    case 'find-type':
      return selectorCapturePlan(
        input.hasActiveApp,
        input.intent,
        selectorUsesByIntent[input.intent],
      );
  }
}

function selectorCapturePlan<const Intent extends SelectorCaptureRuntimeIntent>(
  hasActiveApp: boolean,
  intent: Intent,
  uses: (typeof selectorUsesByIntent)[Intent],
): SelectorCapturePlanFor<Intent> {
  return hasActiveApp
    ? Object.freeze({
        kind: 'selector-active-app',
        intent,
        operation: 'captureSnapshot',
        use: uses[0],
      })
    : Object.freeze({
        kind: 'selector-without-active-app',
        intent,
        operation: 'captureSnapshotWithoutActiveApp',
        use: uses[1],
      });
}

/** Selects one owner-fact-backed capture plan from normalized command/session intent. */
export function resolveSnapshotRuntimePlan(input: {
  customActions: boolean;
  audit?: boolean;
  hasActiveApp: boolean;
}): SnapshotRuntimePlan {
  if (input.audit) {
    return input.hasActiveApp
      ? Object.freeze({ kind: 'audit-active-app', operation: 'captureSnapshot', use: auditUse })
      : Object.freeze({
          kind: 'audit-without-active-app',
          operation: 'captureSnapshotWithoutActiveApp',
          use: auditWithoutActiveAppUse,
        });
  }
  if (!input.customActions) {
    return input.hasActiveApp
      ? Object.freeze({ kind: 'active-app', operation: 'captureSnapshot', use: captureSnapshotUse })
      : Object.freeze({
          kind: 'without-active-app',
          operation: 'captureSnapshotWithoutActiveApp',
          use: captureSnapshotWithoutActiveAppUse,
        });
  }
  return input.hasActiveApp
    ? Object.freeze({
        kind: 'custom-actions-active-app',
        operation: 'captureSnapshotWithCustomActions',
        use: captureSnapshotWithCustomActionsUse,
      })
    : Object.freeze({
        kind: 'custom-actions-without-active-app',
        operation: 'captureSnapshotWithCustomActions',
        use: captureSnapshotWithCustomActionsWithoutActiveAppUse,
      });
}

const captureScreenshotUse = defineUse({ required: ['captureScreenshot'] });
/**
 * Screenshot post-processing that resolves a snapshot taken in the same request — `--overlay-refs`
 * annotates the capture with snapshot refs, `--crop-on` crops it to a snapshot node's frame. The
 * snapshot is part of what the command requires, not something to discover after the PNG is
 * already on disk. Declaring it in the use is what lets admission refuse the whole request up
 * front on a target that can capture pixels but not a tree.
 */
const captureScreenshotWithSnapshotUse = defineUse({
  required: ['captureScreenshot', 'captureSnapshot'],
});

export const screenshotRuntimePlanUses = Object.freeze([
  captureScreenshotUse,
  captureScreenshotWithSnapshotUse,
] as const);

export type ScreenshotRuntimePlan =
  | Readonly<{ kind: 'capture'; use: typeof captureScreenshotUse }>
  | Readonly<{
      kind: 'capture-with-overlay-refs';
      use: typeof captureScreenshotWithSnapshotUse;
    }>
  | Readonly<{
      kind: 'capture-with-crop-on';
      use: typeof captureScreenshotWithSnapshotUse;
    }>;

/** Selects one owner-fact-backed capture plan from normalized command intent. */
export function resolveScreenshotRuntimePlan(
  input: Readonly<{ overlayRefs: boolean; cropOn: boolean }>,
): ScreenshotRuntimePlan {
  if (input.cropOn) {
    return Object.freeze({
      kind: 'capture-with-crop-on',
      use: captureScreenshotWithSnapshotUse,
    });
  }
  return input.overlayRefs
    ? Object.freeze({
        kind: 'capture-with-overlay-refs',
        use: captureScreenshotWithSnapshotUse,
      })
    : Object.freeze({ kind: 'capture', use: captureScreenshotUse });
}
export const deviceBootRuntimeUses = Object.freeze([bootTargetUse, bootTargetHeadlessUse] as const);

export type DeviceReadinessRuntimePlan =
  | Readonly<{
      kind: 'boot-target';
      operation: 'bootTarget';
      use: typeof bootTargetUse;
    }>
  | Readonly<{
      kind: 'boot-target-headless';
      operation: 'bootTargetHeadless';
      use: typeof bootTargetHeadlessUse;
    }>;

const bootTargetPlan = Object.freeze({
  kind: 'boot-target',
  operation: 'bootTarget',
  use: bootTargetUse,
} as const satisfies DeviceReadinessRuntimePlan);

const bootTargetHeadlessPlan = Object.freeze({
  kind: 'boot-target-headless',
  operation: 'bootTargetHeadless',
  use: bootTargetHeadlessUse,
} as const satisfies DeviceReadinessRuntimePlan);

export function resolveDeviceReadinessRuntimePlan(
  input: Readonly<{
    headless: boolean;
  }>,
): DeviceReadinessRuntimePlan {
  return input.headless ? bootTargetHeadlessPlan : bootTargetPlan;
}
export const appStateUse = defineUse({ required: ['ensureReady', 'appState'] });
export const appStateRuntimeUses = Object.freeze([appStateUse] as const);

export const shutdownTargetUse = defineUse({ required: ['shutdownTarget'] });

/**
 * `clipboard`'s action-selected uses (ADR 0019 §9: one bind per handler). `read` and `write` are
 * separate cells because an owner can genuinely have one without the other, so the daemon's
 * `session-clipboard.ts` admits and binds exactly the one the parsed subcommand names.
 */
export const clipboardRuntimePlanUses = Object.freeze([
  clipboardReadUse,
  clipboardWriteUse,
] as const);

/**
 * `settings`' leg-selected uses (ADR 0019 §9: one bind per handler). `settings <setting> <state>`
 * and the bare `settings <setting>` read are separate cells because an owner can hold one without
 * the other — the macOS host can set an appearance it has no ladder to read back — so the daemon's
 * `snapshot-settings.ts` admits and binds exactly the leg the parsed positionals name.
 */
export const settingsRuntimePlanUses = Object.freeze([settingsRuntimeUse, settingReadUse] as const);

/**
 * The catalog's readable settings (`readable: true` in `settings-catalog.ts`). Restated as a value
 * because the CLI's eager command-registry closure evaluates this module and not the catalog; the
 * `Record` key type makes a readable setting missing here, or an extra one, a compile error.
 */
const READABLE_SETTING_SET: Record<ReadableSetting, true> = { 'text-size': true, dnd: true };
export const READABLE_SETTINGS = Object.keys(READABLE_SETTING_SET) as readonly ReadableSetting[];

/** The leg one `settings` request is on, and the owner fact that leg admits. */
export type SettingsRuntimePlan =
  | Readonly<{ kind: 'read'; setting: ReadableSetting; use: typeof settingReadUse }>
  | Readonly<{ kind: 'write'; use: typeof settingsRuntimeUse }>;

const WRITE_SETTINGS_RUNTIME_PLAN: SettingsRuntimePlan = Object.freeze({
  kind: 'write',
  use: settingsRuntimeUse,
});

/**
 * A request reads when it names a readable setting and nothing else; `settings text-size large`
 * names the same word and is a mutation. The command descriptor's effects and the daemon's admitted
 * use both resolve through here, so they cannot disagree.
 */
export function resolveSettingsRuntimePlan(
  positionals: readonly string[] | undefined,
): SettingsRuntimePlan {
  const setting = normalizeVocabularyName(positionals?.[0]);
  if (positionals?.length !== 1 || setting === undefined) return WRITE_SETTINGS_RUNTIME_PLAN;
  return READABLE_SETTINGS.includes(setting)
    ? Object.freeze({ kind: 'read', setting, use: settingReadUse })
    : WRITE_SETTINGS_RUNTIME_PLAN;
}

/** Settings vocabulary normalization: the daemon lowercases its positionals, the CLI does not. */
function normalizeVocabularyName(value: string | undefined): ReadableSetting | undefined {
  const normalized = value?.trim().toLowerCase();
  return READABLE_SETTINGS.find((name) => name === normalized);
}

/**
 * `alert`'s action-selected uses (ADR 0019 §9: one bind per handler). The four legs differ in
 * what they do to the device — one observes, one waits, two press a button — so the daemon's
 * `snapshot-alert.ts` admits and binds exactly the one the parsed subcommand names.
 */
export const alertRuntimePlanUses = Object.freeze([
  alertReadUse,
  alertWaitUse,
  alertAcceptUse,
  alertDismissUse,
] as const);

/**
 * The parsed keyboard action selects one use per request (ADR 0019 §9).
 * The runtime owner declares support for status, dismiss, enter, and press separately.
 */
export const keyboardRuntimePlanUses = Object.freeze([
  keyboardStatusUse,
  keyboardDismissUse,
  keyboardEnterUse,
  keyboardPressUse,
] as const);

export type PlatformRuntimeHost = AppLogRuntimeHost &
  NetworkRuntimeHost &
  Readonly<{
    /** The host this runtime's entry point captured; owners read configuration from it. */
    hostEnvironment: HostEnvironment;
    /** Focused native ports; deployment semantics remain in the owning family packages. */
    appleDeployment: AppleAppDeploymentExecutor;
    androidDeployment: AndroidAppDeploymentExecutor;
    androidTools: AndroidToolHost;
    temporaryFiles: Readonly<{
      create(
        options: Readonly<{ prefix: string; suffix: string }>,
      ): Promise<import('./platform-runtime-host.ts').HostTemporaryTextFile>;
    }>;
    screenRecording: ScreenRecordingRuntimeHost;
    audioProbe: AudioProbeRuntimeHost;
    perf: PerfRuntimeHost;
    snapshot: SnapshotRuntimeHost;
    deviceReadiness: DeviceReadinessRuntimeHost;
    deviceShutdown: DeviceShutdownRuntimeHost;
    localInteractors: LocalApplicationInteractorHost;
    appleApplications: AppleApplicationTools;
    androidApplications: AndroidApplicationTools;
    applicationResources: ApplicationLifecycleResourceLifecycle;
  }>;

export type PlatformRuntimeOwner = DeviceRuntimeOwner<PlatformRuntimeOperations>;

export type PlatformRuntimeModule = RuntimePlatformModule<
  PlatformRuntimeOperations,
  PlatformRuntimeHost
>;

/** Cheap exact-owner metadata stays eager; provider mechanics remain lazy until selection. */
export type PlatformRuntimeProviderModule = Readonly<{
  owner: Extract<RuntimeOwnerRef, { kind: 'provider-runtime' }>;
  loadRuntime(host: PlatformRuntimeHost): Promise<PlatformRuntimeOwner>;
}>;
