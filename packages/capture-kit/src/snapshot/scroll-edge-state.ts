import { AppError } from '@agent-device/kernel/errors';
import type {
  ScrollContainerTarget,
  ScrollMovementObservation,
} from '@agent-device/contracts/scroll-command';
import { SCROLL_REASONS } from '@agent-device/contracts/scroll-reasons';
import type { ScrollDirection } from '@agent-device/contracts/scroll-gesture';
import type { Point, RawSnapshotNode, SnapshotNode } from '@agent-device/kernel/snapshot';

export type ScrollEdge = 'top' | 'bottom';

/**
 * The end-of-content analyzer reads vertical edges only, so a horizontal scroll has no end signal
 * and is bounded by whatever pass or observation budget its caller owns.
 */
export function verticalEdgeFor(direction: ScrollDirection): ScrollEdge | undefined {
  if (direction === 'down') return 'bottom';
  if (direction === 'up') return 'top';
  return undefined;
}

export type ScrollEdgeState = ScrollContainerTarget & {
  canScroll: boolean;
  emptySnapshot: boolean;
  scope?: string;
  /**
   * A cheap signature of what is on screen right now. Two consecutive captures with the same
   * fingerprint but `canScroll` still true mean the scroll did not move the container — the actuator
   * and the detector disagree, which is the stuck-container signature `runScrollEdgePasses` stops on.
   * Optional so manual capture fixtures can opt out of no-progress detection.
   */
  fingerprint?: string;
};

/**
 * Why a capture cannot answer a scroll loop's question at all. Never an outcome about the content:
 * a failed or sparse read coerced to an empty tree is what the edge analyzer reads as "no hidden
 * content", so it has to be refused before anything decides on it.
 */
export type ScrollCaptureRefusal = { reason: 'no-capture' | 'sparse-tree'; detail: string };

/** What one edge capture yields: an analyzed state, or the refusal that kept it from being read. */
export type ScrollEdgeObservation = ScrollEdgeState | { refused: ScrollCaptureRefusal };

function isScrollEdgeRefused(
  observation: ScrollEdgeObservation,
): observation is { refused: ScrollCaptureRefusal } {
  return 'refused' in observation;
}

export type ScrollEdgeTarget = {
  avoidOverlays?: boolean;
  preferredScope?: string;
  point?: Point;
  nodeIndex?: number;
};

const SCROLL_EDGE_PASS_LIMIT = 40;

/**
 * A stuck or rubber-banding surface revisits the same one or two on-screen signatures, while a real
 * scroll keeps producing a new signature every pass. Once a short window has held at most two
 * distinct signatures for enough passes, the gesture is not reaching the container and further
 * flings only bounce — stop long before the 40-pass backstop. Rounded-pixel signatures make a real
 * pass always look new, so this never cuts a scroll that actually moved.
 */
const SCROLL_EDGE_STUCK_WINDOW = 6;
const SCROLL_EDGE_STUCK_MIN_LENGTH = 4;
const SCROLL_EDGE_STUCK_MAX_DISTINCT = 2;

export async function captureScrollEdgeState(params: {
  edge: ScrollEdge;
  target?: ScrollEdgeTarget;
  scope?: string;
  captureNodes: (scope?: string) => Promise<readonly (RawSnapshotNode | SnapshotNode)[]>;
}): Promise<ScrollEdgeState> {
  const { edge, target = {}, scope, captureNodes } = params;
  let state: ScrollEdgeState;
  try {
    const nodes = await captureNodes(scope);
    const { analyzeScrollEdgeState } = await import('./scroll-edge-state/selection.ts');
    state = analyzeScrollEdgeState(nodes, edge, {
      ...target,
      preferredScope: target.preferredScope ?? scope,
    });
  } catch (error) {
    // A typed failure (request cancel, device loss, runner refusal) already names its reason.
    if (error instanceof AppError) throw error;
    throw buildScrollEdgeVerificationError(edge, scope, error);
  }
  if (scope && state.emptySnapshot) {
    return await captureScrollEdgeState({ edge, target, captureNodes });
  }
  return state;
}

/**
 * Everything one tree can answer about this edge — hidden content left, the container that answer
 * was taken on, and the surface signature — with no capture. The one pure door into the analyzer,
 * so every reader of an edge decision goes through the same selection rules.
 */
export async function readScrollEdgeState(
  nodes: readonly (RawSnapshotNode | SnapshotNode)[],
  edge: ScrollEdge,
  target: ScrollEdgeTarget = {},
): Promise<ScrollEdgeState> {
  const { analyzeScrollEdgeState } = await import('./scroll-edge-state/selection.ts');
  return analyzeScrollEdgeState(nodes, edge, target);
}

/** Resolve the swipe geometry without computing a movement fingerprint or taking another capture. */
export async function readScrollContainerTarget(
  nodes: readonly SnapshotNode[],
  edge: ScrollEdge,
  avoidOverlays: boolean,
): Promise<ScrollContainerTarget> {
  const { analyzeScrollContainerTarget } = await import('./scroll-edge-state/selection.ts');
  return analyzeScrollContainerTarget(nodes, edge, avoidOverlays);
}

/**
 * The element a swipe starting at `point` lands on in place of the scroll container this tree
 * resolves for `edge`, or undefined when the start point reaches the container. Pure: no capture.
 */
export async function readSwipeStartOccluder(
  nodes: readonly (RawSnapshotNode | SnapshotNode)[],
  edge: ScrollEdge,
  point: Point,
): Promise<SnapshotNode | undefined> {
  const { analyzeSwipeStartOccluder } = await import('./scroll-edge-state/selection.ts');
  return analyzeSwipeStartOccluder(nodes, edge, point);
}

/**
 * The on-screen signature the `--until` loop tracks to notice a stuck container, computed the same
 * way `captureScrollEdgeState` derives it, so both loops read one signal. Pure: no capture happens.
 */
export async function scrollSurfaceFingerprint(
  nodes: readonly (RawSnapshotNode | SnapshotNode)[],
  edge: ScrollEdge,
): Promise<string> {
  const { analyzeScrollEdgeState } = await import('./scroll-edge-state/selection.ts');
  return analyzeScrollEdgeState(nodes, edge).fingerprint ?? '';
}

/**
 * Has a scroll stopped making progress? True once `recentSignatures` holds at least
 * `SCROLL_EDGE_STUCK_MIN_LENGTH` captures within the last `SCROLL_EDGE_STUCK_WINDOW`, no more than
 * two are distinct, AND the newest capture is one the window already showed — the signature of a
 * container that ignores the gesture or only rubber-bands. A newest signature the window has not seen
 * is a pass that just made real progress, so `A,A,A,B` continues while `A,B,A,B` is stuck. Callers
 * cap `recentSignatures` to the window. Exported so `scroll --until` reuses the one definition of
 * "stuck" rather than a second copy.
 */
export function scrollSurfaceIsStuck(recentSignatures: readonly string[]): boolean {
  if (recentSignatures.length < SCROLL_EDGE_STUCK_MIN_LENGTH) return false;
  const window = recentSignatures.slice(-SCROLL_EDGE_STUCK_WINDOW);
  if (new Set(window).size > SCROLL_EDGE_STUCK_MAX_DISTINCT) return false;
  const newest = window.at(-1);
  return newest !== undefined && window.slice(0, -1).includes(newest);
}

/**
 * Records one pass's surface signature, capped to the trailing window the stuck detector reads. An
 * empty signature is skipped so a container with no positioned descendants stays on its edge/pass
 * signals instead of stacking blanks. `runScrollPasses` is its one caller, so every scroll loop
 * reads the same window.
 */
function pushScrollSurfaceSignature(
  recentSignatures: string[],
  fingerprint: string | undefined,
  window: number,
): void {
  if (!fingerprint) return;
  recentSignatures.push(fingerprint);
  if (recentSignatures.length > window) recentSignatures.shift();
}

/**
 * The one scroll pass loop: observe, refuse an unreadable observation, ask the caller's stop
 * condition, then spend a pass. `scroll top`/`scroll bottom` and `scroll --until` differ only in
 * what stops them and what they call a failure, so every other rule lives here once: the refusal
 * lands before the stop condition reads anything, the budget is checked before the stuck window so
 * an explicit small budget still reports itself, and the first observation precedes the first
 * gesture so an already-satisfied stop costs no scroll.
 */
export async function runScrollPasses<TObservation, TAccepted, TResult>(params: {
  signal?: AbortSignal;
  observe: () => Promise<TObservation>;
  /** Refuses an unreadable capture before its contents reach the decision. */
  accept: (observation: TObservation) => TAccepted;
  decide: (
    observation: TAccepted,
    passes: number,
  ) => Promise<
    { stop: true } | { stop: false; fingerprint?: string; target?: ScrollContainerTarget }
  >;
  passLimit: number;
  passLimitError: (passes: number) => AppError;
  noProgressError: (passes: number) => AppError;
  scroll: (target?: ScrollContainerTarget) => Promise<TResult>;
  /**
   * Waits for the previous fling to come to rest before the next capture. A rubber-banded scroll
   * moves back and forth for a beat after a fling; capturing mid-bounce makes every pass look new and
   * the next fling lands on top of the bounce, compounding it. Default no-op keeps this loop
   * device-free; the daemon supplies a real rest-wait.
   */
  settleAfterPass?: () => Promise<void>;
}): Promise<{ passes: number; result?: TResult }> {
  const { observe, accept, decide, passLimit, scroll, settleAfterPass } = params;
  let passes = 0;
  let result: TResult | undefined;
  const recentSignatures: string[] = [];
  while (true) {
    params.signal?.throwIfAborted();
    const observation = await observe();
    params.signal?.throwIfAborted();
    const decision = await decide(accept(observation), passes);
    params.signal?.throwIfAborted();
    if (decision.stop) return { passes, result };
    if (passes >= passLimit) throw params.passLimitError(passes);
    pushScrollSurfaceSignature(recentSignatures, decision.fingerprint, SCROLL_EDGE_STUCK_WINDOW);
    if (scrollSurfaceIsStuck(recentSignatures)) throw params.noProgressError(passes);
    params.signal?.throwIfAborted();
    result = await scroll(decision.target);
    passes += 1;
    params.signal?.throwIfAborted();
    await settleAfterPass?.();
  }
}

function withEdgeEvidence(broad: ScrollEdgeState, scoped: ScrollEdgeState): ScrollEdgeState {
  return { ...broad, canScroll: scoped.canScroll, fingerprint: scoped.fingerprint };
}

export async function runScrollEdgePasses<TResult>(params: {
  signal?: AbortSignal;
  edge: ScrollEdge;
  avoidOverlays?: boolean;
  captureState: (scope?: string, preferredScope?: string) => Promise<ScrollEdgeObservation>;
  scroll: (target?: ScrollContainerTarget) => Promise<TResult>;
  /** The rest-wait, handed the scope the loop is deciding on so it watches the same container. */
  settleAfterPass?: (scope: string | undefined) => Promise<void>;
}): Promise<{ passes: number; result?: TResult }> {
  const { edge, captureState, scroll, settleAfterPass } = params;
  // The full tree owns both the list bounds and its siblings. A scoped capture
  // supplies only the edge and progress evidence for the same list.
  const verifyDiscovery = async (broad: ScrollEdgeState): Promise<ScrollEdgeObservation> => {
    if (!broad.scope) return broad;
    params.signal?.throwIfAborted();
    const scoped = await captureState(broad.scope);
    if (isScrollEdgeRefused(scoped) || !params.avoidOverlays) return scoped;
    const confirmed = scoped.scope === broad.scope;
    if (confirmed) {
      if (!scoped.canScroll) return withEdgeEvidence(broad, scoped);
      const { areCapturedRectsAtSamePosition } = await import('@agent-device/kernel/rect-center');
      if (areCapturedRectsAtSamePosition(broad.containerRect, scoped.containerRect)) {
        return withEdgeEvidence(broad, scoped);
      }
    }
    params.signal?.throwIfAborted();
    const fresh = await captureState(undefined, broad.scope);
    if (isScrollEdgeRefused(fresh) || !confirmed || fresh.scope !== broad.scope) return fresh;
    return withEdgeEvidence(fresh, scoped);
  };
  let scope: string | undefined;
  const observe = async (): Promise<ScrollEdgeObservation> => {
    const state = await captureState(scope);
    if (isScrollEdgeRefused(state)) return state;
    if (!scope) return await verifyDiscovery(state);
    if (!params.avoidOverlays || !state.canScroll) return state;
    params.signal?.throwIfAborted();
    const broad = await captureState(undefined, scope);
    if (isScrollEdgeRefused(broad)) return broad;
    if (broad.scope === scope && state.scope === scope) return withEdgeEvidence(broad, state);
    return await verifyDiscovery(broad);
  };
  return await runScrollPasses({
    signal: params.signal,
    observe,
    accept: (observation) => {
      if (isScrollEdgeRefused(observation)) {
        throw buildScrollEdgeCaptureError(edge, observation.refused);
      }
      scope = observation.scope;
      return observation;
    },
    decide: async (state) =>
      state.canScroll
        ? { stop: false, fingerprint: state.fingerprint, target: state }
        : { stop: true },
    passLimit: SCROLL_EDGE_PASS_LIMIT,
    passLimitError: (passes) =>
      new AppError(
        'COMMAND_FAILED',
        `scroll ${edge} reached the safety limit before the snapshot showed the edge`,
        {
          reason: SCROLL_REASONS.edgePassLimit.reason,
          edge,
          passes,
          hint: 'The scoped scroll container still reports hidden content. Run scroll <dir> --until <selector> to stop on the element you are after, or snapshot -i to inspect the current state.',
        },
      ),
    noProgressError: (passes) =>
      new AppError(
        'COMMAND_FAILED',
        `scroll ${edge} moved nothing across ${passes} ${passes === 1 ? 'pass' : 'passes'}: the container still reports hidden content but its contents never shifted`,
        {
          reason: SCROLL_REASONS.edgeNoProgress.reason,
          edge,
          passes,
          hint: scrollNoProgressHint({ targetDirectly: 'with scroll <dir> --until <selector>' }),
        },
      ),
    scroll,
    ...(settleAfterPass ? { settleAfterPass: async () => await settleAfterPass(scope) } : {}),
  });
}

/**
 * `honoredPixels` is the travel the gesture planner actually produced, which is not always the
 * travel that was asked for: one gesture cannot cross more than the viewport axis minus its edge
 * padding, so a large `amount` saturates. Naming the honored distance is what keeps
 * `scroll down 3` from reporting a three-viewport scroll it never performed.
 *
 * `movement` is what the owner measured after the gesture (#2714), and it outranks the requested
 * distance: a directional scroll that observed no change cannot answer with a travel figure, since
 * that number describes the swipe that was dispatched, not content that moved.
 */
export function formatScrollEdgeMessage(params: {
  direction: ScrollDirection;
  edge?: ScrollEdge | undefined;
  passes: number;
  amount?: number | undefined;
  pixels?: number | undefined;
  honoredPixels?: number | undefined;
  movement?: ScrollMovementObservation | undefined;
}): string {
  const { direction, edge, passes, amount, pixels, honoredPixels, movement } = params;
  if (edge && passes === 0) {
    return `Already at ${edge}; no hidden content ${edge === 'bottom' ? 'below' : 'above'} detected`;
  }
  if (edge) return `Scrolled to ${edge} with ${passes} ${direction} passes`;
  const verticalEdge = verticalEdgeFor(direction);
  if (movement === 'at-edge' && verticalEdge) {
    // The same honesty the zero-pass branch above holds: the analyzer reports no hidden content
    // DETECTED, which is not a claim that the content provably ends here. A horizontal scroll has
    // no edge signal to report, so it falls through to the distance it was asked for.
    return `Scrolled ${direction} and no hidden content ${
      verticalEdge === 'bottom' ? 'below' : 'above'
    } was detected`;
  }
  if (movement === 'unchanged') {
    return `Scrolled ${direction} and the visible content did not change`;
  }
  const gesture = direction + scrollDistanceSuffix(amount, pixels, honoredPixels);
  return movement === undefined || movement === 'unobserved'
    ? `Sent a scroll ${gesture}. Movement was not verified.`
    : `Scrolled ${gesture}`;
}

function scrollDistanceSuffix(amount?: number, pixels?: number, honoredPixels?: number): string {
  if (pixels !== undefined) return ` by ${honoredPixels ?? pixels}px`;
  if (amount === undefined) return '';
  return honoredPixels === undefined
    ? ` by ${amount}`
    : ` by ${amount} of the viewport (${honoredPixels}px)`;
}

/**
 * What a caller does next when a scroll moved nothing while the container still had content to
 * reveal: one hint, because every loop that notices has the same recovery.
 *
 * `targetDirectly` names the form the failing command has for reaching an inner scroller — `scroll
 * --until` already IS that form, so it says only "target it directly". The raw-drag sentence belongs
 * only where the command can say where a swipe would land: a tvOS scroll is a remote keypress with no
 * coordinates to name, and advice nobody can follow is noise.
 */
export function scrollNoProgressHint(
  params: Readonly<{ targetDirectly?: string; rawDrag?: boolean }> = {},
): string {
  const target =
    params.targetDirectly === undefined
      ? 'target it directly'
      : `target it directly ${params.targetDirectly}`;
  const reached =
    `The scroll is not reaching this container. If a field is focused, dismiss the keyboard first; ` +
    `if it is nested inside another scroller, ${target}.`;
  if (params.rawDrag === false) return reached;
  return (
    reached +
    ` Some lists ignore synthesized scrolls — a raw drag moves them: swipe x1 y1 x2 y2 started inside the list.`
  );
}

export function buildScrollEdgeCaptureError(
  edge: ScrollEdge,
  refusal: ScrollCaptureRefusal,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${edge} could not read the screen: ${refusal.detail}`,
    {
      reason: SCROLL_REASONS.edgeCaptureUnreadable.reason,
      edge,
      captureRefusal: refusal.reason,
      hint:
        refusal.reason === 'no-capture'
          ? 'Run snapshot -i to see whether the app is producing an accessibility tree at all, and retry once it does.'
          : 'The accessibility tree came back sparse, so it cannot show whether content remains. Run screenshot, inspect the image, and navigate by coordinates until snapshot -i reports a full tree.',
    },
  );
}

function buildScrollEdgeVerificationError(
  edge: ScrollEdge,
  scope: string | undefined,
  cause: unknown,
): AppError {
  if (scope) {
    return new AppError(
      'COMMAND_FAILED',
      `Failed to verify scroll ${edge} state for scoped container`,
      {
        scope,
        hint: `scroll ${edge} could not verify the scoped scroll container. Run snapshot -i for the current screen and retry with a visible scroll target.`,
      },
      cause,
    );
  }
  return new AppError(
    'COMMAND_FAILED',
    `Failed to verify scroll ${edge} state`,
    {
      hint: `scroll ${edge} needs a snapshot showing hidden content ${edge === 'bottom' ? 'below' : 'above'} before it will move.`,
    },
    cause,
  );
}
