import type { Platform, PublicPlatform } from '@agent-device/kernel/device';
import {
  centerOfRect,
  type Point,
  type Rect,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import {
  findNearestAncestor,
  findSnapshotAncestor,
  isIosApplicationElement,
  normalizeType,
  isViewportRootNode,
  resolveViewportRect,
} from '@agent-device/contracts/snapshot';
import { isSnapshotNodeInteractionBlocked } from '@agent-device/capture-kit/snapshot-occlusion';
import {
  areRectsApproximatelyEqual,
  normalizeRect,
  resolveRectCenter,
} from '@agent-device/kernel/rect-center';
import { intersectArea } from '@agent-device/kernel/screenshot-geometry';
import { isSemanticTouchTarget } from './touch-semantics.ts';
import type { TouchWarningReason } from '@agent-device/contracts/interaction';
import type { InteractionAction } from './interaction-action.ts';

type ActionableTouchResolutionReason =
  | 'same-rect-descendant'
  | 'semantic-target'
  | 'hittable-ancestor'
  | 'overly-broad-ancestor'
  | 'original'
  | 'covered';

type ActionableTouchResolution = {
  node: SnapshotNode;
  reason: ActionableTouchResolutionReason;
};

type ActionableTouchIndex = {
  nodesByIndex: ReadonlyMap<number, SnapshotNode>;
  childrenByParentIndex: ReadonlyMap<number, readonly SnapshotNode[]>;
  viewportRootRects: readonly Rect[];
};

type ActionableTouchCandidateClassification =
  | { kind: 'equivalent'; node: SnapshotNode }
  | { kind: 'ambiguous'; candidates: SnapshotNode[] };

export function classifyActionableTouchCandidates(
  nodes: SnapshotNode[],
  candidates: SnapshotNode[],
  platform?: Platform | PublicPlatform,
): ActionableTouchCandidateClassification {
  const index = buildActionableTouchIndex(nodes);
  if (!candidatesFormSingleAncestryChain(candidates, index.nodesByIndex)) {
    return { kind: 'ambiguous', candidates };
  }
  const targets =
    platform === 'ios' && candidates.some(isSemanticTouchTarget)
      ? candidates.filter((node) => !isNonHittableApplicationRoot(node))
      : candidates;
  const first = targets[0];
  if (!first) return { kind: 'ambiguous', candidates };
  const actionable = resolveActionableTouchResolutionWithIndex(nodes, first, index).node;
  for (const candidate of targets.slice(1)) {
    if (
      resolveActionableTouchResolutionWithIndex(nodes, candidate, index).node.index !==
      actionable.index
    ) {
      const wrapperControl = resolveUnverifiedWrapperControlWithIndex(targets, index);
      return wrapperControl
        ? { kind: 'equivalent', node: wrapperControl }
        : { kind: 'ambiguous', candidates };
    }
  }
  return { kind: 'equivalent', node: actionable };
}

function isNonHittableApplicationRoot(node: SnapshotNode): boolean {
  return (
    isIosApplicationElement(node) &&
    node.depth === 0 &&
    node.parentIndex === undefined &&
    node.hittable === false
  );
}

function candidatesFormSingleAncestryChain(
  candidates: readonly SnapshotNode[],
  byIndex: ReadonlyMap<number, SnapshotNode>,
): boolean {
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const left = candidates[i]!;
      const right = candidates[j]!;
      if (!isAncestorOf(left, right, byIndex) && !isAncestorOf(right, left, byIndex)) return false;
    }
  }
  return true;
}

function isAncestorOf(
  candidateAncestor: SnapshotNode,
  candidateDescendant: SnapshotNode,
  byIndex: ReadonlyMap<number, SnapshotNode>,
): boolean {
  let current = candidateDescendant;
  const visited = new Set<number>();
  while (current.parentIndex !== undefined && !visited.has(current.index)) {
    visited.add(current.index);
    if (current.parentIndex === candidateAncestor.index) return true;
    const parent = byIndex.get(current.parentIndex);
    if (!parent) return false;
    current = parent;
  }
  return false;
}

/** One control reported through a wrapper differs by under a point per edge:
 * a 36 pt toolbar button reports as 35 pt at x + 0.667 on iOS. */
const WRAPPER_RECT_SLACK = 1;

/**
 * The control of a single ancestry chain that is one actionable control wrapped
 * by non-actionable wrappers, or null when the chain does not denote one
 * control.
 *
 * Regular iOS snapshots omit unverified hittability, and
 * `findPreferredActionableDescendant` requires verified hittability, so a
 * SwiftUI wrapper can never relate to its own control through the resolution
 * ladder: `press` sees two actionable elements and a uniqueness read (`is
 * visible`, `get attrs`) sees two matches for one toolbar button. The collapse
 * stays narrow on purpose: every candidate above the control must be a
 * non-actionable wrapper, so a chain of two real controls (a cell and the button
 * inside it) keeps the existing ambiguity refusal instead of silently resolving
 * to the descendant. Candidates carrying any hittability fact, and candidates
 * that do not form one ancestry chain, also keep the existing rules.
 */
function resolveUnverifiedWrapperControlWithIndex(
  candidates: readonly SnapshotNode[],
  index: ActionableTouchIndex,
): SnapshotNode | null {
  if (candidates.length < 2) return null;
  if (!candidatesFormSingleAncestryChain(candidates, index.nodesByIndex)) return null;
  if (candidates.some((candidate) => candidate.hittable !== undefined)) return null;
  const control = candidates.reduce((deepest, candidate) =>
    (candidate.depth ?? 0) > (deepest.depth ?? 0) ? candidate : deepest,
  );
  if (!isSemanticTouchTarget(control)) return null;
  const wrapsOnlyNonActionable = candidates.every(
    (candidate) => candidate === control || !isSemanticTouchTarget(candidate),
  );
  if (!wrapsOnlyNonActionable) return null;
  const controlRect = normalizeRect(control.rect);
  if (!controlRect) return null;
  return candidates.every((candidate) =>
    agreesWithinWrapperSlack(normalizeRect(candidate.rect), controlRect),
  )
    ? control
    : null;
}

/**
 * The mirror half of the RN pair is not a view the app authored: it is the
 * synthetic element the platform reports for the reporter's accessibility
 * subtree, and it carries that reportage in its role/subrole
 * (`RCTAccessibilityElement` / `UIAccessibilityElement`, measured live via
 * `snapshot --raw`). Requiring it on every non-reporter candidate is what
 * distinguishes "one element the platform reported twice" from "two authored
 * elements that happen to share a label and a frame" — geometry cannot tell
 * those apart, only the reportage can. An authored child (a nested `<Text>`
 * styled to the same label at the same place, a `<View>` carrying the same
 * accessibilityLabel) has view-backed role/subrole and keeps the refusal.
 */
function isReportedAccessibilityElement(node: SnapshotNode): boolean {
  const roles = [node.type, node.role, node.subrole].map((value) => normalizeType(value ?? ''));
  return roles.some((role) => role.includes('accessibilityelement'));
}

/**
 * The React Native text shape, captured live from the fixture Catalog screen: a
 * `RCTParagraphComponentView` reporting the accessibility label (and the app's
 * `testID`) with its own `RCTAccessibilityElement` child repeating the identical
 * label at the identical rect. React Native exposes one authored `<Text>` this way,
 * so every label selector on RN text answers twice and the uniqueness rows would
 * refuse a line of text that is plainly on screen.
 *
 * The pair denotes one element, and the surviving one is the OUTER reporter: it
 * carries the identifier the app authored, it is the node the first-match rows
 * already answer with, and it is the node the interactive snapshot publishes —
 * `collectIosRepeatedStaticSuppression` keeps the outer reporter and suppresses the
 * mirror, which is why `snapshot -i` has always listed that line once while a
 * regular capture listed it twice. After the collapse, a read names the row an
 * interactive snapshot showed.
 *
 * Narrowest rule, and every clause is evidence rather than convenience:
 * - one ancestry chain — matches in distinct subtrees stay ambiguous;
 * - identical non-empty labels and rects agreeing within wrapper slack — a nested
 *   `<Text>` that repeats a word at its own position is a second run of text, not
 *   a mirror, and a distinct rect proves it;
 * - every non-reporter candidate is a reported accessibility element (above) —
 *   same label AND same frame is exactly the case where geometry cannot
 *   distinguish a mirror from a second authored element, so the reportage is
 *   required and an authored same-frame child stays ambiguous;
 * - no candidate is a semantic touch target — a button labelled like its own static
 *   text is two roles the caller still has to choose between (that shape is the
 *   wrapper rule above's job, through the hittability door it keeps);
 * - unlike the wrapper rule, candidates MAY carry hittability facts: the platform
 * *does* report them for this pair, which is exactly why the wrapper rule declines
 *   it and this one exists.
 */
function resolveTextEchoReporterWithIndex(
  candidates: readonly SnapshotNode[],
  index: ActionableTouchIndex,
): SnapshotNode | null {
  if (candidates.length < 2) return null;
  if (!candidatesFormSingleAncestryChain(candidates, index.nodesByIndex)) return null;
  if (candidates.some((candidate) => isSemanticTouchTarget(candidate))) return null;
  const reporter = candidates.reduce((outermost, candidate) =>
    (candidate.depth ?? 0) < (outermost.depth ?? 0) ? candidate : outermost,
  );
  const reporterLabel = reporter.label?.trim();
  if (!reporterLabel) return null;
  const reporterRect = normalizeRect(reporter.rect);
  if (!reporterRect) return null;
  const mirrorsOneReporter = candidates.every(
    (candidate) =>
      (candidate === reporter || isReportedAccessibilityElement(candidate)) &&
      candidate.label?.trim() === reporterLabel &&
      agreesWithinWrapperSlack(normalizeRect(candidate.rect), reporterRect),
  );
  return mirrorsOneReporter ? reporter : null;
}

/**
 * The structural rules that recognize a refused candidate set as ONE element the
 * platform reported twice, and name the node it should resolve to: a control under
 * its own accessibility wrapper, or an authored text reporter and its accessibility
 * mirror. Both the read door and the replay verification gate consume this, so a
 * screen cannot resolve one way live and another way under replay.
 */
export function resolveElementReportedTwice(
  nodes: SnapshotNode[],
  candidates: readonly SnapshotNode[],
): SnapshotNode | null {
  const index = buildActionableTouchIndex(nodes);
  return (
    resolveUnverifiedWrapperControlWithIndex(candidates, index) ??
    resolveTextEchoReporterWithIndex(candidates, index)
  );
}

function agreesWithinWrapperSlack(rect: Rect | null, controlRect: Rect): boolean {
  if (!rect) return false;
  return (
    Math.abs(rect.x - controlRect.x) <= WRAPPER_RECT_SLACK &&
    Math.abs(rect.y - controlRect.y) <= WRAPPER_RECT_SLACK &&
    Math.abs(rect.width - controlRect.width) <= WRAPPER_RECT_SLACK &&
    Math.abs(rect.height - controlRect.height) <= WRAPPER_RECT_SLACK
  );
}

export function isRootInteractionContainer(
  node: SnapshotNode,
  root: SnapshotNode | undefined,
): boolean {
  if (!root?.rect || !node.rect) return false;
  if (!isViewportRootNode(node)) return false;
  const left = node.rect;
  const right = root.rect;
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

export function resolveActionableTouchResolution(
  nodes: SnapshotNode[],
  node: SnapshotNode,
): ActionableTouchResolution {
  return resolveActionableTouchResolutionWithIndex(nodes, node);
}

/** Resolves many candidates against one snapshot without rebuilding its indexes. */
export function createActionableTouchResolver(
  nodes: SnapshotNode[],
): (node: SnapshotNode) => ActionableTouchResolution {
  const index = buildActionableTouchIndex(nodes);
  return (node) => resolveActionableTouchResolutionWithIndex(nodes, node, index);
}

function resolveActionableTouchResolutionWithIndex(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  index?: ActionableTouchIndex,
): ActionableTouchResolution {
  if (isSnapshotNodeInteractionBlocked(node)) {
    return { node, reason: 'covered' };
  }
  return (
    resolvePreferredDescendant(nodes, node, index) ??
    resolveSemanticTarget(node) ??
    resolveHittableAncestor(nodes, node, index) ?? { node, reason: 'original' }
  );
}

function resolvePreferredDescendant(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  index: ActionableTouchIndex | undefined,
): ActionableTouchResolution | null {
  const descendant = findPreferredActionableDescendant(nodes, node, index);
  return descendant?.rect && resolveRectCenter(descendant.rect)
    ? { node: descendant, reason: 'same-rect-descendant' }
    : null;
}

function resolveSemanticTarget(node: SnapshotNode): ActionableTouchResolution | null {
  return isSemanticTouchTarget(node) && node.rect && resolveRectCenter(node.rect)
    ? { node, reason: 'semantic-target' }
    : null;
}

function resolveHittableAncestor(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  index: ActionableTouchIndex | undefined,
): ActionableTouchResolution | null {
  const ancestor = findNearestHittableAncestor(nodes, node, index);
  if (!ancestor?.rect || isSnapshotNodeInteractionBlocked(ancestor)) return null;
  if (!resolveRectCenter(ancestor.rect)) return null;
  if (isOverlyBroadAncestor(node, ancestor, nodes, index)) {
    return { node, reason: 'overly-broad-ancestor' };
  }
  return { node: ancestor, reason: 'hittable-ancestor' };
}

function findNearestHittableAncestor(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  index: ActionableTouchIndex | undefined,
): SnapshotNode | null {
  if (node.hittable) return node;
  const isHittable = (parent: SnapshotNode) => parent.hittable === true;
  if (!index) return findNearestAncestor(nodes, node, isHittable);
  return findSnapshotAncestor(nodes, node, index.nodesByIndex, (parent) =>
    isHittable(parent) ? parent : null,
  );
}

function findPreferredActionableDescendant(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  index: ActionableTouchIndex | undefined,
): SnapshotNode | null {
  const targetRect = normalizeRect(node.rect);
  if (!targetRect) return null;

  let current = node;
  const visited = new Set<number>();
  while (!visited.has(current.index)) {
    visited.add(current.index);
    const children = index
      ? (index.childrenByParentIndex.get(current.index) ?? [])
      : nodes.filter((candidate) => candidate.parentIndex === current.index);
    const sameRectChildren = children.filter((candidate) => {
      if (!candidate.hittable || isSnapshotNodeInteractionBlocked(candidate)) return false;
      const candidateRect = normalizeRect(candidate.rect);
      return candidateRect ? areRectsApproximatelyEqual(candidateRect, targetRect) : false;
    });
    if (sameRectChildren.length !== 1) {
      break;
    }
    current = sameRectChildren[0]!;
  }

  return current === node ? null : current;
}

function isOverlyBroadAncestor(
  node: SnapshotNode,
  ancestor: SnapshotNode,
  nodes: SnapshotNode[],
  index: ActionableTouchIndex | undefined,
): boolean {
  const nodeRect = normalizeRect(node.rect);
  const ancestorRect = normalizeRect(ancestor.rect);
  if (!nodeRect || !ancestorRect) return false;
  if (isScrollingContainer(ancestor) && !areRectsApproximatelyEqual(nodeRect, ancestorRect)) {
    return true;
  }
  const rootViewportRect = resolveViewportRect(nodes, nodeRect, index?.viewportRootRects);
  if (!rootViewportRect) return false;
  if (!isRectViewportSized(ancestorRect, rootViewportRect)) return false;
  return !areRectsApproximatelyEqual(nodeRect, ancestorRect);
}

function isScrollingContainer(node: SnapshotNode): boolean {
  const type = normalizeType(node.type ?? '');
  return (
    type.includes('scrollview') ||
    type.includes('scrollarea') ||
    type.includes('listview') ||
    type.includes('recyclerview') ||
    type.includes('collectionview') ||
    type === 'list' ||
    type === 'table' ||
    type === 'collection'
  );
}

function buildActionableTouchIndex(nodes: readonly SnapshotNode[]): ActionableTouchIndex {
  const nodesByIndex = new Map<number, SnapshotNode>();
  const childrenByParentIndex = new Map<number, SnapshotNode[]>();
  const viewportRootRects: Rect[] = [];
  for (const node of nodes) {
    nodesByIndex.set(node.index, node);
    if (typeof node.parentIndex === 'number') {
      const children = childrenByParentIndex.get(node.parentIndex);
      if (children) children.push(node);
      else childrenByParentIndex.set(node.parentIndex, [node]);
    }
    if (isViewportRootNode(node)) {
      const rect = normalizeRect(node.rect);
      if (rect) viewportRootRects.push(rect);
    }
  }
  return { nodesByIndex, childrenByParentIndex, viewportRootRects };
}

function isRectViewportSized(rect: Rect, viewportRect: Rect): boolean {
  const overlapArea = intersectArea(rect, viewportRect);
  const rectArea = rect.width * rect.height;
  const viewportArea = viewportRect.width * viewportRect.height;
  if (overlapArea <= 0 || rectArea <= 0 || viewportArea <= 0) return false;

  const viewportCoverage = overlapArea / viewportArea;
  const rectCoverage = overlapArea / rectArea;
  return viewportCoverage >= 0.9 && rectCoverage >= 0.8;
}

/** Rect edges the platform reports a nested control and its row with can differ by this much. */
const NESTED_CONTROL_SLACK = 1;

/**
 * Whether `node` is a touch control that lies inside the area of a larger touch control of the same
 * snapshot: the shape of a swipe action beside its row. Only such a control can be reported
 * geometrically hittable while a tap at its centre reaches the row instead, so only such a control
 * is worth a native hittability read before a press. A top-level control, and a control inside a
 * container that is not itself a touch target (a tab bar, a scroll area), never match.
 *
 * Document order is not paint order, so this decides nothing about cover. It only selects which
 * presses pay for the native read.
 */
export function isNestedTouchControl(nodes: readonly SnapshotNode[], node: SnapshotNode): boolean {
  const rect = normalizeRect(node.rect);
  if (!rect || !isSemanticTouchTarget(node)) return false;
  return nodes.some((other) => {
    if (other.index === node.index || !isSemanticTouchTarget(other)) return false;
    const outer = normalizeRect(other.rect);
    if (!outer) return false;
    const encloses =
      outer.x <= rect.x + NESTED_CONTROL_SLACK &&
      outer.y <= rect.y + NESTED_CONTROL_SLACK &&
      outer.x + outer.width >= rect.x + rect.width - NESTED_CONTROL_SLACK &&
      outer.y + outer.height >= rect.y + rect.height - NESTED_CONTROL_SLACK;
    const larger =
      outer.width > rect.width + NESTED_CONTROL_SLACK ||
      outer.height > rect.height + NESTED_CONTROL_SLACK;
    return encloses && larger;
  });
}

/**
 * iOS AX `hittable` flags are unreliable on deep React Native trees (see #1037:
 * a map-pin annotation exact-matched a longer recents row label and reported tap
 * success while doing nothing visible). We deliberately do NOT fail or filter on
 * this signal - that would break selectors that only ever resolve to nodes the
 * platform marks non-hittable. Instead, surface it so the caller can notice a
 * likely no-op tap and re-target with a ref or a more specific selector/longer text.
 *
 * A disabled target of a press is the second cause. Its hint replaces the general one, because another
 * selector does not help there. It does not need `hittable: false`: Android reports a disabled control
 * as hittable. The press is sent anyway, because some apps act on a control that they draw as disabled.
 *
 * The annotation half of the `nonHittable` guarantee, shared by the acting runtime paths and
 * `find <locator> focus|type`, which dispatches focus directly.
 */
export function describeNonHittableTarget(
  node: SnapshotNode,
  action: InteractionAction,
): { targetHittable?: boolean; hint?: string; warningReason?: TouchWarningReason } {
  if (node.enabled === false && PRESS_ACTIONS.has(action)) {
    return {
      ...(node.hittable === false ? { targetHittable: false } : {}),
      ...disabledTargetHint('The target is disabled, so the app may have ignored this touch.'),
    };
  }
  if (node.hittable !== false) return {};
  return {
    targetHittable: false,
    hint: `The resolved element reports hittable: false, so this ${action} may have had no visible effect. Verify with a snapshot, or prefer a @ref or a longer/more specific selector to target the intended element.`,
  };
}

/** The disabled cause for a ref plan, where the response otherwise describes only the first key. */
export function describeDisabledPlanTarget(
  targets: readonly { node?: SnapshotNode; point?: Point }[],
): {
  hint?: string;
  warningReason?: TouchWarningReason;
} {
  if (!targets.some(({ node }) => node?.enabled === false)) return {};
  return disabledTargetHint(
    'At least one target is disabled, so the app may have ignored its touch.',
  );
}

const PRESS_ACTIONS: ReadonlySet<InteractionAction> = new Set(['click', 'press', 'longPress']);

function disabledTargetHint(cause: string): { hint: string; warningReason: TouchWarningReason } {
  return {
    warningReason: 'target_disabled',
    hint: `${cause} If nothing changed, enable it first, take a fresh snapshot -i, and retry.`,
  };
}

/**
 * How native `find` orders the candidates its locator matched. Ordering is a separate question from
 * matching: it asks which candidate an agent most plausibly meant to touch, using the same
 * actionability policy the interaction itself will run.
 */
export function preferOnscreenMatches(
  matches: SnapshotNode[],
  nodes: SnapshotNode[],
): SnapshotNode[] {
  const viewport = nodes[0]?.rect;
  if (!viewport) return matches;
  const onscreen = matches.filter((node) => {
    if (!node.rect) return false;
    const center = centerOfRect(node.rect);
    return (
      center.x >= viewport.x &&
      center.x <= viewport.x + viewport.width &&
      center.y >= viewport.y &&
      center.y <= viewport.y + viewport.height
    );
  });
  const preferred = onscreen.length > 0 ? onscreen : matches;
  if (preferred.length < 2) return preferred;
  return rankInteractiveMatches(preferred, nodes, createActionableTouchResolver(nodes));
}

function rankInteractiveMatches(
  matches: SnapshotNode[],
  nodes: SnapshotNode[],
  resolveTouch: ReturnType<typeof createActionableTouchResolver>,
): SnapshotNode[] {
  return matches
    .map((node, index) => ({
      node,
      index,
      score: interactiveMatchScore(node, nodes, resolveTouch),
    }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return rectArea(left.node) - rectArea(right.node) || left.index - right.index;
    })
    .map((entry) => entry.node);
}

function interactiveMatchScore(
  node: SnapshotNode,
  nodes: SnapshotNode[],
  resolveTouch: ReturnType<typeof createActionableTouchResolver>,
): number {
  const resolution = resolveTouch(node);
  if (resolution.reason === 'covered') return 0;
  const resolved = resolvedTouchScore(resolution, nodes[0]);
  if (resolved > 0) return resolved;
  if (node.hittable && node.rect && !isRootInteractionContainer(node, nodes[0])) return 3;
  return node.rect ? 1 : 0;
}

function resolvedTouchScore(
  resolution: ReturnType<typeof resolveActionableTouchResolution>,
  root: SnapshotNode | undefined,
): number {
  if (!resolution.node.rect) return 0;
  if (resolution.reason === 'semantic-target' || resolution.reason === 'same-rect-descendant') {
    return 4;
  }
  if (
    resolution.reason === 'hittable-ancestor' &&
    !isRootInteractionContainer(resolution.node, root)
  ) {
    return 2;
  }
  return 0;
}

function rectArea(node: SnapshotNode): number {
  return node.rect ? node.rect.width * node.rect.height : Number.POSITIVE_INFINITY;
}
