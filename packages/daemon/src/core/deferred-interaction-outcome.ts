import type { CommandFlags } from '@agent-device/contracts/command';
import type { SettleObservation, SurfaceScopedNodes } from '@agent-device/contracts/interaction';
import type { PostOpenObservation } from '@agent-device/contracts/application-lifecycle-runtime';
import type { SnapshotCaptureAnnotations } from '@agent-device/contracts/capture';
import { isApplePlatform, isMobilePlatform } from '@agent-device/kernel/device';
import {
  isStaticTextNode,
  snapshotNodeKind,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { MovingTargetBaseline } from '@agent-device/contracts/runtime-contract';
import {
  captureAndroidFreshnessRecoveredAttempt,
  clearAndroidSnapshotFreshness,
  getActiveAndroidSnapshotFreshness,
  markAndroidSnapshotFreshness,
} from './session-snapshot-freshness.ts';
import {
  isNavigationSensitiveAction,
  type SnapshotFreshnessMode,
} from '@agent-device/capture-kit/snapshot-freshness';
import {
  areInteractionSurfaceSignaturesStable,
  buildInteractionSurfaceSignature,
  classifyPostGestureBaselineEvidence,
  hasNewIdentifiedContent,
  haveIdenticalDiscriminatingSurfaces,
  summarizeDiscriminatingSurfaceDivergence,
  snapshotSurfaceComparisonKey,
} from './interaction-surface-signature.ts';
import {
  POST_GESTURE_STABILITY_SCHEDULE,
  runPostGestureStabilityLoop,
  type PostGestureStabilityOutcome,
} from '@agent-device/capture-kit/post-gesture-stability';
import { isViewportRootNode, systemSurfaceBundleId } from '@agent-device/contracts/snapshot';
import type { DeferredSurface, SessionState } from './session-state.ts';

/**
 * The deferred interaction outcome: the daemon's answer to "did that mutation
 * actually take effect?", produced after the mutation's own response has been
 * sent. This module is its one interface — every mutating route marks through
 * `markDeferredInteractionOutcome` right after dispatch (an app open also marks
 * `markPostOpenStabilization` once its session is published), and every snapshot
 * capture resolves through `resolveDeferredInteractionOutcome`. The two
 * SessionState fields stay with their owner modules; this module is itself the
 * `postGestureStabilization` owner (R7), so hosting the interface here adds no
 * new node to the R9 type cycle — the seam lives in a node that was already on
 * the member-to-member paths it now concentrates.
 *
 * Distinct from the opt-in same-response settled observation
 * (`--settle`/`--verify`, `packages/command-runtime/src/commands/interaction/runtime/settle.ts`), and
 * deliberately scoped to these post-action markers only: ADR 0014's ref-frame
 * expiry and ADR 0012/0016's staged repair protocol are different consistency
 * disciplines and never route through here.
 */

/**
 * Mutation-side marking, called once per mutating dispatch after the device op
 * returned. Each marker keeps its own eligibility gate, so callers do not
 * pre-filter — an ineligible action simply marks nothing.
 */
export type DeferredInteractionOutcomeMark = {
  command: string;
  /** Action used for freshness/stabilization eligibility; defaults to `command`. */
  action?: string;
  positionals: string[];
  flags: CommandFlags | undefined;
  androidFreshnessBaseline?: SnapshotState | undefined;
  /**
   * The tree this mutation resolved its target against, when it resolved one (#3471). Feeds the
   * moving-target baseline; absent for the routes that dispatch without a daemon tree.
   */
  preActionTree?: SurfaceScopedNodes | undefined;
  /**
   * The action's own `--settle` observation, when it ran one (#3471). Its `diff` is the load-bearing
   * field: the runtime attaches it only when the loop converged AND stored its settled tree within
   * one surface, which is exactly when that published tree may stand as the baseline.
   */
  settle?: SettleObservation | undefined;
  /**
   * Set when the dispatch sent no gesture: the surface `holdDeferredSurface` read before the ADR 0014
   * seam. The mutation then marks nothing, and the session keeps what it held before it.
   */
  noGesture?: HeldDeferredSurface | undefined;
};

/** The session's deferred surface as a mutation found it, before its ADR 0014 seam could retire it. */
export type HeldDeferredSurface = { readonly surface: DeferredSurface | undefined };

export function holdDeferredSurface(session: SessionState): HeldDeferredSurface {
  return { surface: session.deferredSurface };
}

export function markDeferredInteractionOutcome(
  params: DeferredInteractionOutcomeMark & { session: SessionState },
): void {
  const {
    session,
    command,
    action = command,
    positionals,
    flags,
    androidFreshnessBaseline,
    preActionTree,
    settle,
    noGesture,
  } = params;
  if (noGesture) {
    // Nothing moved, so the earlier mutation's record still describes the screen. A `stabilize`
    // record survives the seam on its own; a `recheck` record the seam retired comes back.
    if (noGesture.surface?.kind === 'recheck' && session.deferredSurface === undefined) {
      session.deferredSurface = noGesture.surface;
    }
    return;
  }
  if (isNavigationSensitiveAction(action)) {
    // A converged settle stored its final capture as the session snapshot (`diff` is attached only
    // then). When the helper also proved that capture a complete read after a cache reset, it is
    // already the fresh post-action tree the window would wait for. Convergence alone is no proof:
    // two stale dumps can agree.
    if (settle?.diff !== undefined && session.snapshot?.freshTraversal === true) {
      clearAndroidSnapshotFreshness(session);
    } else {
      markAndroidSnapshotFreshness(session, action, androidFreshnessBaseline ?? session.snapshot);
    }
  }
  // The two post-action mechanisms are complementary, and this is the seam that keeps them apart.
  // A gesture-shaped mutation hands its unsettled surface to the capture side: every following
  // capture runs the quiet-window loop before it returns a tree, so the moving-target gate would
  // only re-do that wait. A mutation that marks no stabilization — the press whose own effect was
  // an animation — is the case nothing else watches, and is exactly what the gate is for. It also
  // never displaces a stabilization some earlier mutation still owes: an `@ref` press spends no
  // capture, so a scroll's owed loop can still be pending here, and erasing it would drop the
  // #1542/#1600 unsettled-tree check the scroll bought.
  if (markSurfaceStabilization(session, action, positionals, flags)) return;
  if (pendingSurfaceStabilization(session)) return;
  markMovingTargetBaseline(session, preActionTree, settle?.diff !== undefined);
}

/**
 * The rest-proof baseline, carrying the same facts `surfaceScopedNodes` mints. Built here because this
 * module is on the eager path of most daemon entries, and importing `capture-kit/snapshot-baseline`
 * adds a module to each of their closures (ADR 0027).
 */
function restTree(snapshot: SnapshotState | undefined): SurfaceScopedNodes | undefined {
  if (!snapshot) return undefined;
  const surfaceBundleId = systemSurfaceBundleId(snapshot.systemSurface);
  return {
    nodes: snapshot.nodes,
    ...(surfaceBundleId ? { surfaceBundleId } : {}),
    ...(snapshot.presentedSurface ? { presentedSurface: snapshot.presentedSurface } : {}),
  };
}

/** Whether this mutation left an unsettled surface for the capture side to steady. */
function markSurfaceStabilization(
  session: SessionState,
  action: string,
  positionals: string[] = [],
  flags?: CommandFlags,
): boolean {
  if (!supportsPostGestureStabilization(session.device)) return false;
  if (!isPostGestureStabilizingAction(action, positionals, flags)) return false;
  // No extra capture: `session.snapshot` is still whatever was captured
  // before this gesture dispatched (this call happens post-dispatch,
  // pre-capture — the last known pre-action snapshot). An empty signature is
  // never stored: "no usable baseline" has exactly one
  // representation (absent), so no consumer has to tell `undefined` from `[]`
  // — and the loop cannot rebase a baseline that was never really there.
  // Constructing the baseline here is the whole distrust authorization. The loop is
  // not given a second platform flag that could disagree with it.
  const baselineSignature = requiresPostGestureBaselineDistrust(session.device)
    ? buildInteractionSurfaceSignature(session.snapshot?.nodes ?? [])
    : undefined;
  session.deferredSurface = {
    kind: 'stabilize',
    action,
    positionals,
    markedAt: Date.now(),
    ...(baselineSignature?.length
      ? {
          // The baseline the loop judges against AND re-baselines under; see
          // `DeferredSurface.baseline`.
          baseline: {
            provenance: 'pre-action' as const,
            signature: baselineSignature,
            comparisonKey: snapshotSurfaceComparisonKey(session.snapshot),
            keyboard: session.snapshot?.keyboard,
          },
        }
      : {}),
  };
  return true;
}

/**
 * Records the tree a finished mutation acted through, stamped at the instant it finished (#3471) —
 * the `recheck` variant of the session's deferred surface, for the mutation that marks no
 * stabilization: the press whose own effect was an animation, which nothing else watches.
 *
 * `preActionTree` is the observation the action resolved its target against, and is required: a
 * mutation that resolved nothing has no tree to describe where things were, and substituting an
 * older snapshot would attribute to this action a surface it never looked at. A tree that names no
 * nodes records nothing either, for the same reason — an empty tree would make every later target
 * read as newly arrived, which is a claim about motion no action here ever observed. That is also
 * why the routes that dispatch with no tree of their own leave the session idle: a raw coordinate
 * unless `--verify`/`--settle` made it capture one, a Maestro direct-selector tap, `back`, an app
 * open. The ordinary navigate-then-tap step pays the gate nothing.
 *
 * `restProved` switches the tree to the session's published one, and is set only when the action's
 * own settle loop converged AND stored its settled tree. Everything else keeps the pre-action tree,
 * a timed-out loop included: the session's snapshot may hold a freshness capture, a `@ref` press's
 * authorized frame, a lone `--verify` capture, or the newest read of a surface that never quieted,
 * and none of those proves rest. Preferring it because it merely differs from the tree the action
 * resolved against is the same forbidden substitution, from the other side.
 */
function markMovingTargetBaseline(
  session: SessionState,
  preActionTree: SurfaceScopedNodes | undefined,
  restProved: boolean,
): void {
  const tree = restProved ? restTree(session.snapshot) : preActionTree;
  if (!tree || tree.nodes.length === 0) {
    retireMovingTargetBaseline(session);
    return;
  }
  session.deferredSurface = {
    kind: 'recheck',
    baseline: { finishedAt: Date.now(), tree },
  };
}

/**
 * Retires the `recheck` variant only, from ADR 0014's device side-effect seam. A gate out of evidence
 * goes idle rather than reconstructing a baseline from another source. A pending stabilization is
 * left alone: the seam fires on the way INTO every device op, including the gesture that just marked
 * one, and the capture side still owes that loop.
 */
export function retireMovingTargetBaseline(session: SessionState): void {
  if (session.deferredSurface?.kind !== 'recheck') return;
  session.deferredSurface = undefined;
}

/**
 * The baseline the #3471 gate screens a freshly resolved rect against, or nothing when the session
 * is idle or owes the capture-side loop instead. The tree is carried to the command layer because
 * the gate judges a new rect against the tree the PREVIOUS action acted through — the `snapshot`
 * beside it is the newest observation, which is the one thing that cannot show a target having
 * moved.
 */
export function movingTargetBaseline(
  session: SessionState | undefined,
): MovingTargetBaseline | undefined {
  return session?.deferredSurface?.kind === 'recheck'
    ? session.deferredSurface.baseline
    : undefined;
}

/**
 * Called once an Apple app open has published its session. Every verdict means the open launched an
 * app, and none proves its first screen: an `observable` app can still show its launch or loading
 * surface. The next capture therefore waits for the first screen (#3354, #3367). An open that
 * reports no verdict launched no app, such as a URL or deep link, and does not mark. No baseline: the
 * pre-open tree is a different surface, so the open is never reported as having no effect.
 *
 * The record replaces whatever the session's deferred surface held. A scroll's owed stabilization
 * judged the scroll against its pre-action tree, and a moving-target baseline describes where the
 * previous action's targets were. The open launched or foregrounded an app, so both describe a screen
 * the open replaced: a verdict against them would charge the open's effect to the earlier action.
 *
 * A caller that verifies the screen by polling it opts out with `postGestureStabilization: false`,
 * as on a scroll or swipe: a game or canvas app that labels nothing would otherwise hold the next
 * capture for the whole budget. When the open launched an app, on any platform, the opt-out also
 * clears the record an earlier action left pending, so the next capture pays no wait at all.
 *
 * Apple only: {@link showsFirstScreen} reads the Application and Window roots of an Apple tree, and
 * an Android tree has no root node to tell them apart.
 */
export function markPostOpenStabilization(
  session: SessionState,
  observation: PostOpenObservation | undefined,
  flags?: CommandFlags,
): void {
  if (observation === undefined) return;
  if (flags?.postGestureStabilization === false) {
    session.deferredSurface = undefined;
    return;
  }
  if (!isApplePlatform(session.device.platform)) return;
  if (!supportsPostGestureStabilization(session.device)) return;
  session.deferredSurface = {
    kind: 'stabilize',
    action: 'open',
    positionals: [],
    markedAt: Date.now(),
    readiness: 'first-screen',
  };
}

/**
 * Whether a launched app's tree shows its first screen: besides the Application and Window roots, it
 * reads something other than a busy indicator or a lone status line. Measured on Bluesky, the
 * storyboard splash is one unlabeled full-screen Image and the empty React Native root is one
 * unlabeled view, and each can hold unchanged for longer than a second. A busy indicator is labeled
 * ("In progress") but says only that the screen is not ready. A lone text is a status line: a cold
 * Expo bundle shows only "Bundling 91%…", and two reads 200 ms apart agree on it. So the screen is
 * ready once a readable element is not text, such as a button, or two different texts show. No node
 * count or quiet window is needed: a one-button screen is ready at once, and a splash never is.
 */
function showsFirstScreen(nodes: readonly SnapshotNode[]): boolean {
  const texts = new Set<string>();
  for (const node of nodes) {
    if (isViewportRootNode(node)) continue;
    const reading = node.label?.trim() || node.value?.trim();
    if (!reading) continue;
    const role = snapshotNodeKind(node);
    if (BUSY_INDICATOR_ROLES.has(role)) continue;
    if (!isStaticTextNode(node)) return true;
    texts.add(reading);
    if (texts.size > 1) return true;
  }
  return false;
}

const BUSY_INDICATOR_ROLES: ReadonlySet<string> = new Set([
  'activity-indicator',
  'progress-indicator',
]);

function clearSurfaceStabilization(session: SessionState | undefined): void {
  if (session?.deferredSurface?.kind !== 'stabilize') return;
  session.deferredSurface = undefined;
}

/**
 * Lets the quiet window of a `--settle` about to run stand in for the owed stabilization. Android
 * only: its captures read the current screen, while an Apple tree can repeat the pre-gesture one
 * ({@link requiresPostGestureBaselineDistrust}). A window shorter than the loop's own poll interval
 * proves less rest than the loop does, so it replaces nothing. Absent means settle's default.
 */
export function replaceStabilizationWithSettle(
  session: SessionState | undefined,
  requestedQuietMs: number | undefined,
): void {
  if (session?.device.platform !== 'android') return;
  if (
    requestedQuietMs !== undefined &&
    requestedQuietMs < POST_GESTURE_STABILITY_SCHEDULE.intervalMs
  ) {
    return;
  }
  clearSurfaceStabilization(session);
}

/**
 * The one read of the pending capture-side stabilization. The boolean below is what callers outside
 * this module ask; this is the record itself, for the loop that has to run it and for the tests that
 * pin what a marker stored. Nothing else narrows the variant.
 */
export function pendingSurfaceStabilization(
  session: SessionState | undefined,
): Extract<DeferredSurface, { kind: 'stabilize' }> | undefined {
  return session?.deferredSurface?.kind === 'stabilize' ? session.deferredSurface : undefined;
}

/**
 * The one read other modules are allowed: "is a stabilization pending on this
 * session right now?" — the gate that pauses the Maestro iOS selector route
 * and the selector snapshot cache while the tree may still be moving. Callers
 * never see the field shape; what a pending record contains is this module's
 * implementation.
 */
export function isPostGestureStabilizationPending(session: SessionState | undefined): boolean {
  return pendingSurfaceStabilization(session) !== undefined;
}

export type DeferredOutcomeSnapshotAttempt = {
  snapshot: SnapshotState;
  annotations: SnapshotCaptureAnnotations;
};

type DeferredOutcomeCaptureParams = {
  session: SessionState | undefined;
  device: SessionState['device'];
  /** Whether the capture the verdict rides on was interactive-only filtered. */
  interactiveOnly: boolean;
  androidFreshnessMode?: SnapshotFreshnessMode;
  capture: (firstScreenBaseline?: true) => Promise<DeferredOutcomeSnapshotAttempt>;
  assertCurrent?: () => void;
};

export type DeferredOutcomeCaptureResult = {
  snapshot: SnapshotState;
} & SnapshotCaptureAnnotations;

/**
 * Capture-side resolution: when the session carries a deferred outcome, run
 * the capture through the machinery that settles it (post-gesture
 * stabilization, then Android freshness recovery) and
 * return the resolved capture. Returns undefined when nothing is deferred —
 * the caller then captures plainly.
 */
export async function resolveDeferredInteractionOutcome(
  params: DeferredOutcomeCaptureParams,
): Promise<DeferredOutcomeCaptureResult | undefined> {
  if (
    isMobilePlatform(params.device) &&
    params.session &&
    isPostGestureStabilizationPending(params.session)
  ) {
    return await capturePostGestureAwareSnapshot({ ...params, session: params.session });
  }
  const freshness = getActiveAndroidSnapshotFreshness(params.session);
  if (freshness && params.device.platform === 'android') {
    const latest = await captureAndroidFreshnessRecoveredAttempt(params, freshness);
    return {
      snapshot: latest.snapshot,
      ...latest.annotations,
    };
  }
  return undefined;
}

async function capturePostGestureAwareSnapshot(
  params: DeferredOutcomeCaptureParams & { session: SessionState },
): Promise<DeferredOutcomeCaptureResult> {
  const stabilized = await capturePostGestureStabilizedResult({
    session: params.session,
    assertCurrent: params.assertCurrent,
    capture: (baseline) => capturePostActionSnapshotAttempt(params, baseline),
    readSnapshot: (attempt) => attempt.snapshot,
  });
  return resolvedPostGestureCapture(stabilized);
}

async function capturePostActionSnapshotAttempt(
  params: DeferredOutcomeCaptureParams & { session: SessionState },
  baseline?: true,
): Promise<DeferredOutcomeSnapshotAttempt> {
  params.assertCurrent?.();
  const freshness = getActiveAndroidSnapshotFreshness(params.session);
  if (freshness && params.device.platform === 'android') {
    return await captureAndroidFreshnessRecoveredAttempt(params, freshness);
  }
  return baseline ? await params.capture(true) : await params.capture();
}

/**
 * Session-aware adapter over the pure stability loop
 * (`post-gesture-stability.ts`): reads the pending record, supplies the
 * interaction-surface comparators from interaction-surface-signature as hooks,
 * and — as the R7 owner — clears `postGestureStabilization` once the loop
 * has run, on settle, timeout and an aborted capture alike.
 */
export async function capturePostGestureStabilizedResult<T>(params: {
  session: SessionState | undefined;
  capture: (firstScreenBaseline?: true) => Promise<T>;
  readSnapshot: (result: T) => SnapshotState;
  assertCurrent?: () => void;
}): Promise<PostGestureStabilityOutcome<T>> {
  const { session, capture, readSnapshot } = params;
  const pending = pendingSurfaceStabilization(session);
  if (!session || !supportsPostGestureStabilization(session.device) || !pending) {
    return { value: await capture() };
  }

  let first = pending.readiness === 'first-screen';
  // Entering the loop consumes the record. It is cleared on every exit: a settled surface, the
  // stabilization timeout, or a capture that threw. A later capture on the session never pays this
  // gesture's loop again.
  try {
    return await runPostGestureStabilityLoop({
      pending: {
        action: pending.action,
        positionals: pending.positionals ?? [],
        baseline: pending.baseline,
        ...(pending.readiness ? { readiness: pending.readiness } : {}),
      },
      hooks: {
        capture: () => {
          // A launch observation can start the pair. Every later poll must read the live screen.
          if (!first) return capture();
          first = false;
          return capture(true);
        },
        readSurface: (value) => {
          const snapshot = readSnapshot(value);
          return {
            signature: buildInteractionSurfaceSignature(snapshot.nodes),
            comparisonKey: snapshotSurfaceComparisonKey(snapshot),
            quietComparisonKey: snapshot.quietComparisonKey,
            orderedAcquisition: snapshot.orderedAcquisition,
            keyboard: snapshot.keyboard,
          };
        },
        signaturesStable: areInteractionSurfaceSignaturesStable,
        classifyBaselineEvidence: classifyPostGestureBaselineEvidence,
        hasNewIdentifiedContent,
        surfacesIdentical: haveIdenticalDiscriminatingSurfaces,
        summarizeDivergence: summarizeDiscriminatingSurfaceDivergence,
        showsFirstScreen: (value) => showsFirstScreen(readSnapshot(value).nodes),
      },
    });
  } finally {
    params.assertCurrent?.();
    clearSurfaceStabilization(session);
  }
}

/** The stabilized attempt as a capture result: the tree carries the gesture's outcome as its own fact. */
function resolvedPostGestureCapture(
  stabilized: PostGestureStabilityOutcome<DeferredOutcomeSnapshotAttempt>,
): DeferredOutcomeCaptureResult {
  const { snapshot, annotations } = stabilized.value;
  if (stabilized.postGestureOutcome) snapshot.postGestureOutcome = stabilized.postGestureOutcome;
  return { snapshot, ...annotations };
}

export function stripInternalInteractionFlags(
  flags: CommandFlags | undefined,
): CommandFlags | undefined {
  if (!flags?.postGestureStabilization) return flags;
  const { postGestureStabilization: _postGestureStabilization, ...publicFlags } = flags;
  return publicFlags;
}

function isPostGestureStabilizingAction(
  action: string,
  positionals: string[],
  flags: CommandFlags | undefined,
): boolean {
  if (flags?.postGestureStabilization === false) return false;
  if (flags?.postGestureStabilization === true) return true;
  if (action === 'swipe' || action === 'scroll') return true;
  return action === 'gesture' && positionals[0] === 'swipe';
}

function supportsPostGestureStabilization(device: SessionState['device']): boolean {
  return isMobilePlatform(device);
}

/**
 * Apple-only gate for defect 2's baseline-distrust check (#1542). Android's
 * persistent helper clears its accessibility-node cache before every capture
 * (`AccessibilityTreeCapture.capture` →  `clearAccessibilityCache`,
 * #1254/#1259), so an Android post-gesture read is fresh by construction and
 * cannot reproduce the stale-but-internally-consistent AX tree this check
 * exists to catch. Gating here keeps Android's stabilization latency and
 * semantics untouched — this only ever adds cost on the Apple lane.
 */
function requiresPostGestureBaselineDistrust(device: SessionState['device']): boolean {
  return isApplePlatform(device.platform);
}
