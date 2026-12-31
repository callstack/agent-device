import type {
  ScrollCommandOptions,
  ScrollContainerTarget,
} from '@agent-device/contracts/scroll-command';
import type { SnapshotResult } from '@agent-device/contracts/interactor-types';
import type { ScrollDirection } from '@agent-device/contracts/scroll-gesture';
import {
  DEFAULT_SCROLL_UNTIL_PASSES,
  SCROLL_UNTIL_MAX_PASSES,
} from '@agent-device/contracts/scroll-command';
import { SCROLL_REASONS } from '@agent-device/contracts/scroll-reasons';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type { Platform, PublicPlatform } from '@agent-device/kernel/device';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import { centerOfRect, type Rect, type SnapshotNode } from '@agent-device/kernel/snapshot';
import { sparseCaptureQuality } from '@agent-device/selectors/absence-observation';
import {
  createSnapshotVisibility,
  findNearestScrollableAncestor,
  isUsefulVisibilityAnchor,
  type SnapshotVisibility,
} from '@agent-device/contracts/snapshot';
import { evaluateIsPredicate } from '@agent-device/selectors';
import { resolveSelectorPipeline } from '@agent-device/selectors/selector-pipeline';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import {
  SCROLL_GESTURE_HINT,
  readScrollEdgeState,
  runScrollPasses,
  verticalEdgeFor,
  type ScrollCaptureRefusal,
} from '@agent-device/capture-kit/scroll-edge-state';

/**
 * Everything `scroll --until <selector>` needs beyond the ordinary scroll: when a pass has arrived,
 * when the capture cannot answer that at all, and how the two failures read.
 *
 * One module beside the route that runs it. `scroll` reaches a device in exactly one place (ADR
 * 0019, `scroll-runtime.ts`), so there is no second caller to keep in agreement and no reason for
 * this to be a package surface. `scroll top`/`scroll bottom` borrow `readScrollCapture` from
 * here so both loops share one definition of readable without loading another module.
 */

type KeyboardRefusal = Readonly<{ reason: string; hint: string }>;

/**
 * Scrolls until the selector matches a node that is on screen.
 *
 * Each pass reads the tree once and that read answers three questions in order: is the capture
 * usable, has the target arrived, and is there anywhere left to go. Refusing an unusable capture
 * first is what keeps a failed read from being reported as end-of-content — coercing it to an empty
 * tree makes the edge analyzer say "no room below".
 *
 * Vertical scrolling uses the surface fingerprint to detect a lack of progress. Hidden-content
 * hints alone cannot establish an edge because virtualized content may not be in the tree.
 * Horizontal scrolls are bounded by the pass budget alone.
 * The first capture happens before the first gesture, so an already-visible target costs no scroll.
 */
export async function runScrollUntilVisible<TResult>(params: {
  selector: string;
  direction: ScrollDirection;
  platform: Platform | PublicPlatform;
  /**
   * The session app. With one, the loop ends when a capture shows the Android launcher or a
   * different foreground application than the first one named. It may start in another
   * application, such as a browser tab the session app opened.
   */
  appBundleId?: string;
  /** Whether each pass measures the siblings that cover the list it hands to `scroll`. */
  avoidOverlays: boolean;
  signal?: AbortSignal;
  passLimit?: number;
  capture: () => Promise<SnapshotResult>;
  scroll: (target?: ScrollContainerTarget) => Promise<TResult>;
}): Promise<{ passes: number; result?: TResult }> {
  const { selector, direction, platform, appBundleId, capture, scroll } = params;
  const edge = verticalEdgeFor(direction);
  const isLauncherPackage =
    platform === 'android' && appBundleId
      ? (await import('./android-foreground-surface.ts')).isAndroidLauncherPackage
      : undefined;
  let gestures = 0;
  let searchedPackage: string | undefined;
  let previousFingerprint: string | undefined;
  let previousContainer: string | undefined;
  let observedMovement = false;
  let keyboardRefusal: KeyboardRefusal | undefined;
  try {
    const { passes, result } = await runScrollPasses({
      signal: params.signal,
      observe: capture,
      accept: (captured) => {
        const foregroundPackage = captured.androidSnapshot?.foregroundWindowPackage;
        if (appBundleId && isLauncherPackage && foregroundPackage) {
          const expectedPackage =
            searchedPackage ??
            (isLauncherPackage(foregroundPackage) ? appBundleId : foregroundPackage);
          if (foregroundPackage !== expectedPackage) {
            throw scrollUntilAppNotForegroundError(direction, selector, gestures, {
              expectedPackage,
              foregroundPackage,
            });
          }
          searchedPackage = foregroundPackage;
        }
        const read = readScrollCapture(captured);
        if ('refused' in read) throw scrollUntilCaptureError(direction, selector, read.refused);
        return { nodes: read.nodes, keyboard: captured.keyboard };
      },
      decide: async ({ nodes, keyboard }) => {
        const visibility = await selectorVisibility(nodes, selector, platform, direction, keyboard);
        if (visibility === 'visible') return { stop: true };
        keyboardRefusal =
          visibility === 'behind-keyboard'
            ? {
                reason: (await import('@agent-device/contracts/tap-keyboard-occlusion'))
                  .TAP_KEYBOARD_OCCLUDES_TARGET_REASON,
                hint: 'End editing to hide the keyboard, then retry scroll --until.',
              }
            : undefined;
        // Horizontal scrolling has no edge analyzer and uses only the pass budget.
        if (!edge) return { stop: false };
        const state = await readScrollEdgeState(nodes, edge, {
          avoidOverlays: params.avoidOverlays,
        });
        const container = state.containerRect && JSON.stringify([state.containerRect, state.scope]);
        if (container !== previousContainer) observedMovement = false;
        if (
          container &&
          container === previousContainer &&
          state.fingerprint &&
          previousFingerprint &&
          state.fingerprint !== previousFingerprint
        ) {
          observedMovement = true;
        }
        previousContainer = container;
        previousFingerprint = container ? state.fingerprint : undefined;
        return { stop: false, fingerprint: state.fingerprint, target: state };
      },
      passLimit: params.passLimit ?? DEFAULT_SCROLL_UNTIL_PASSES,
      passLimitError: (passes) =>
        keyboardRefusal
          ? scrollUntilPassLimitBehindKeyboardError(direction, selector, passes, keyboardRefusal)
          : scrollUntilNotFoundError(direction, selector, passes),
      noProgressError: (passes) =>
        keyboardRefusal
          ? new AppError(
              'COMMAND_FAILED',
              `The keyboard covers ${selector} and scrolling did not reveal it.`,
              { ...keyboardRefusal, selector, direction, passes },
            )
          : observedMovement
            ? scrollUntilEdgeError(direction, selector, passes)
            : scrollUntilNoProgressError(direction, selector, passes),
      scroll: async (target) => {
        gestures += 1;
        return await scroll(target);
      },
    });
    return { passes, ...(result === undefined ? {} : { result }) };
  } catch (error) {
    if (gestures === 0 && error instanceof AppError) throw discloseDispatch(error, 'no');
    throw error;
  }
}

/**
 * The list one default pass may be sized to. Absent when the request names its own distance or
 * duration, when nothing was measured, or when a sibling covers part of the list: rows under it are
 * not readable, so the height overstates what a pass may skip.
 */
export function defaultListPass(
  options: ScrollCommandOptions,
  target: ScrollContainerTarget | undefined,
): { listPassRect?: Rect } {
  const explicit = options.amount ?? options.pixels ?? options.durationMs;
  if (explicit !== undefined || !target?.containerRect || target.startOccluders?.length) return {};
  return { listPassRect: target.containerRect };
}

export function formatScrollUntilMessage(
  direction: ScrollDirection,
  selector: string,
  passes: number,
): string {
  if (passes === 0) return `${selector} was already visible; no ${direction} scroll needed`;
  return `Scrolled ${direction} ${passes} ${passes === 1 ? 'pass' : 'passes'} until ${selector} was visible`;
}

/**
 * Does this selector match a node that is visible right now?
 *
 * Two questions, not one: the `wait` pipeline row answers presence and ignores off-screen, then
 * `is visible`'s own predicate answers the rest. Borrowing that predicate rather than a narrower
 * geometry check is what keeps `scroll --until X` from stopping on a node that `is visible X` would
 * then reject — it carries the Android `visibleToUser` rule, non-positive rects, the hittable
 * fallback and anchor resolution too. SOME match, not the first: a list whose rows share a selector
 * can hold an off-screen twin above the fold.
 *
 * On iOS, a visible match can still sit behind the keyboard. `behind-keyboard` means every visible
 * match does and a downward scroll can move it.
 */
async function selectorVisibility(
  nodes: SnapshotNode[],
  selector: string,
  platform: Platform | PublicPlatform,
  direction: ScrollDirection,
  keyboard: SnapshotResult['keyboard'],
): Promise<'visible' | 'behind-keyboard' | 'not-visible'> {
  const outcome = await resolveSelectorPipeline(SELECTOR_PIPELINE_POLICIES.wait, nodes, selector, {
    platform,
  });
  const matched =
    outcome.kind === 'target' || outcome.kind === 'ambiguous'
      ? outcome.matchedNodes
      : outcome.kind === 'occluded'
        ? [outcome.node]
        : [];
  // One index for every candidate from this capture, so the rows a shared selector matched do not
  // each rebuild the node map and viewport rects of the same tree (#1970).
  const visibility = createSnapshotVisibility(nodes);
  const visible = matched.filter(
    (node) => evaluateIsPredicate({ predicate: 'visible', node, visibility, platform }).pass,
  );
  if (visible.length === 0) return 'not-visible';
  if (platform !== 'ios' || direction !== 'down') return 'visible';
  if (keyboard?.kind !== 'visible' && keyboard?.kind !== 'derived') return 'visible';
  const { resolveKeyboardTapOcclusion } =
    await import('@agent-device/contracts/tap-keyboard-occlusion');
  const covered = visible.every((node) => {
    const rect = node.rect ?? resolveAnchorRect(node, visibility, platform);
    if (!rect) return false;
    const point = centerOfRect(rect);
    return (
      resolveKeyboardTapOcclusion({ nodes, node, viewport: null, keyboard, point }).kind ===
      'occluded'
    );
  });
  if (!covered) return 'visible';
  return (await areInVerticalScrollers(nodes, visible, visibility)) ? 'behind-keyboard' : 'visible';
}

/**
 * Whether a vertical scroll can move every one of these matches. Only hidden content above or below
 * proves the axis: a container type alone also names horizontal pagers and carousels.
 */
async function areInVerticalScrollers(
  nodes: SnapshotNode[],
  matches: readonly SnapshotNode[],
  visibility: SnapshotVisibility,
): Promise<boolean> {
  const { deriveMobileSnapshotHiddenContentHints } =
    await import('@agent-device/capture-kit/mobile-snapshot-semantics');
  const hints = deriveMobileSnapshotHiddenContentHints(nodes);
  const scrollsVertically = (node: SnapshotNode): boolean => {
    const hint = hints.get(node.index);
    return Boolean(
      node.hiddenContentAbove ||
      node.hiddenContentBelow ||
      hint?.hiddenContentAbove ||
      hint?.hiddenContentBelow,
    );
  };
  return matches.every(
    (node) =>
      findNearestScrollableAncestor(node, visibility.nodeByIndex, scrollsVertically) !== null,
  );
}

/** The frame of the nearest ancestor that can stand in for a match without its own frame. */
function resolveAnchorRect(
  node: SnapshotNode,
  visibility: SnapshotVisibility,
  platform: Platform | PublicPlatform,
): Rect | null {
  return visibility.findAncestor(node, (ancestor) =>
    isUsefulVisibilityAnchor(ancestor, platform) && isPositiveFiniteRect(ancestor.rect)
      ? ancestor.rect
      : null,
  );
}

/**
 * The nodes a scroll loop may read, or why the capture cannot answer at all. Sparseness is the
 * question absence assertions ask, answered by the same helper rather than a second definition of
 * readable. Truncation is deliberately NOT refused: a truncated tree is real and readable with its
 * tail missing, and refusing it would fail large screens where the answer is plainly in view.
 */
export function readScrollCapture(
  result: SnapshotResult,
): { refused: ScrollCaptureRefusal } | { nodes: SnapshotNode[] } {
  const { nodes, backend, quality } = result;
  // Sparseness first: a backend that names why its tree is unusable (the Android helper's
  // presentation failure ships no nodes and a sparse verdict) gives the better answer.
  const sparse = sparseCaptureQuality({ backend, nodes: nodes ?? [], snapshotQuality: quality });
  if (sparse) {
    const detail = sparse.reason ?? 'the capture backend reported a sparse tree';
    return { refused: { reason: 'sparse-tree', detail } };
  }
  if (nodes === undefined) {
    const detail = 'the capture returned no accessibility tree';
    return { refused: { reason: 'no-capture', detail } };
  }
  if (nodes.length === 0) {
    const detail = 'the capture returned an empty accessibility tree';
    return { refused: { reason: 'no-capture', detail } };
  }
  return { nodes };
}

function scrollUntilNotFoundError(
  direction: ScrollDirection,
  selector: string,
  passes: number,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} spent its ${passes}-pass budget without ${selector} becoming visible`,
    {
      reason: SCROLL_REASONS.untilPassLimit.reason,
      selector,
      direction,
      passes,
      hint: `Allow more gestures with --max-passes <n> (up to ${SCROLL_UNTIL_MAX_PASSES}), or run snapshot -i to inspect the current screen.`,
    },
  );
}

function scrollUntilPassLimitBehindKeyboardError(
  direction: ScrollDirection,
  selector: string,
  passes: number,
  refusal: KeyboardRefusal,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} spent its ${passes}-pass budget with ${selector} still behind the keyboard`,
    {
      ...refusal,
      selector,
      direction,
      passes,
      hint: `${refusal.hint} To keep scrolling instead, allow more gestures with --max-passes <n> (up to ${SCROLL_UNTIL_MAX_PASSES}).`,
    },
  );
}

function scrollUntilEdgeError(
  direction: ScrollDirection,
  selector: string,
  passes: number,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} reached the end of the scrollable content after ${passes} ${passes === 1 ? 'pass' : 'passes'} without ${selector} becoming visible`,
    {
      reason: SCROLL_REASONS.untilEdgeReached.reason,
      selector,
      direction,
      passes,
      hint: 'The content may end here. Run snapshot -i to inspect the screen, scroll the opposite direction, or check the selector; the element may be on another screen.',
    },
  );
}

function scrollUntilNoProgressError(
  direction: ScrollDirection,
  selector: string,
  passes: number,
): AppError {
  const spent = `${passes} ${passes === 1 ? 'pass' : 'passes'}`;
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} --until ${selector} moved nothing across ${spent}: the on-screen content never shifted`,
    {
      reason: SCROLL_REASONS.untilNoProgress.reason,
      selector,
      direction,
      passes,
      hint: `The content may have ended, or the scroll may not be reaching this container. Check the selector and run snapshot -i to inspect the screen. If a field is focused, dismiss the keyboard; if the container is nested, target it directly. ${SCROLL_GESTURE_HINT}`,
    },
  );
}

function scrollUntilAppNotForegroundError(
  direction: ScrollDirection,
  selector: string,
  passes: number,
  packages: { expectedPackage: string; foregroundPackage: string },
): AppError {
  const { expectedPackage, foregroundPackage } = packages;
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} --until ${selector} stopped after ${passes} ${passes === 1 ? 'pass' : 'passes'}: ${foregroundPackage} is in the foreground instead of ${expectedPackage}`,
    {
      reason: SCROLL_REASONS.untilAppNotForeground.reason,
      selector,
      direction,
      passes,
      expectedPackage,
      foregroundPackage,
      hint: `The app may have crashed or another app may have opened. Run snapshot -i to inspect the screen. Answer a permission dialog with alert. To return to the app, use open.`,
    },
  );
}

function scrollUntilCaptureError(
  direction: ScrollDirection,
  selector: string,
  refusal: ScrollCaptureRefusal,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} --until ${selector} could not read the screen: ${refusal.detail}`,
    {
      reason: SCROLL_REASONS.untilCaptureUnreadable.reason,
      selector,
      direction,
      captureRefusal: refusal.reason,
      hint:
        refusal.reason === 'no-capture'
          ? 'Run snapshot -i to see whether the app is producing an accessibility tree at all, and retry once it does.'
          : 'The accessibility tree came back sparse, so its refs and selectors are not trustworthy. Run screenshot, inspect the image, and navigate by coordinates until snapshot -i reports a full tree.',
    },
  );
}
