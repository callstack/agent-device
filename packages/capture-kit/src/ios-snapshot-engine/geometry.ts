import type { Rect, RawSnapshotNode, SnapshotQualityNote } from '@agent-device/kernel/snapshot';
import {
  intersectRects,
  isGeometricallyActionable,
  isPositiveFiniteRect,
} from '@agent-device/kernel/rect';
import {
  areRectsApproximatelyEqual,
  attachSnapshotNodeFloatingBars,
  findSameFrameControl,
  withSnapshotNodeCutControl,
} from '@agent-device/kernel/rect-center';
import { normalizeType } from '@agent-device/contracts/snapshot';
import { validateIosSnapshotGraph } from './graph.ts';
import {
  collectModalContainedIndexes,
  rootTraversal,
  traversalDecision,
  type BranchState,
  type GeometryDecision,
} from './geometry-policy.ts';
import {
  collectChildrenByParent,
  collectSubtreeByParentLinks,
  isScrollableSnapshotType,
} from './tree.ts';
import type {
  IosSnapshotFoldOptions,
  IosSnapshotFoldPolicy,
  IosSnapshotPresentationNode,
  IosSnapshotPresentationStats,
} from './types.ts';

export function foldIosSnapshot(
  nodes: readonly RawSnapshotNode[],
  viewport: Rect,
  interactiveOnly: boolean,
  policy: IosSnapshotFoldPolicy,
  options: IosSnapshotFoldOptions = {},
): {
  nodes: IosSnapshotPresentationNode[];
  stats: IosSnapshotPresentationStats;
  qualityNotes?: SnapshotQualityNote[];
} {
  // The fold interprets one acquisition's tree, so a refusal it raises counts in that tree.
  validateIosSnapshotGraph(nodes, 'acquired');
  const modalContained = collectModalContainedIndexes(nodes);
  const presentable = nodes.filter((node) => !modalContained.has(node.index));
  const hasChildren = buildChildPresence(presentable);
  const states = new Map<number, BranchState>();
  const kept: IosSnapshotPresentationNode[] = [];
  const hints = new Map<number, { above: boolean; below: boolean }>();
  let parentClipLookups = 0;
  let clippedNodeCount = 0;
  let droppedNodeCount = 0;

  for (const node of presentable) {
    const parentState = readParentState(node, states, () => {
      parentClipLookups += 1;
    });
    const parentTraversal = parentState?.traversal ?? rootTraversal();
    const parentAnchor = policy === 'cursor-projected' ? parentState?.anchor : undefined;
    const decision = traversalDecision(
      node,
      parentTraversal,
      viewport,
      interactiveOnly,
      hasChildren.has(node.index),
      policy,
    );

    if (isPositiveFiniteRect(node.rect)) {
      if (
        decision.isIncluded &&
        decision.effectiveRect &&
        !sameRect(node.rect, decision.effectiveRect)
      ) {
        clippedNodeCount += 1;
      } else if (!decision.isIncluded && !isPositiveFiniteRect(decision.effectiveRect)) {
        droppedNodeCount += 1;
      }
    }
    recordHiddenContentHint(decision, parentAnchor, hints);
    const foldedNode = appendFoldedNode(node, decision, parentState, kept, viewport, options);
    const anchor = nextScrollAnchor(decision, parentAnchor, foldedNode.keptIndex);
    states.set(node.index, {
      traversal: decision.descendants,
      anchor,
      keptIndex: foldedNode.keptIndex,
      keptDepth: foldedNode.keptDepth,
    });
  }

  const presented = applyHiddenContentHints(hints, kept);
  return {
    nodes: presented,
    ...(clippedNodeCount + droppedNodeCount > 0
      ? {
          qualityNotes: [
            { code: 'regular-geometry-clipped' as const, clippedNodeCount, droppedNodeCount },
          ],
        }
      : {}),
    stats: {
      presentedNodeCount: presented.length,
      sourceNodeCount: nodes.length,
      parentClipLookups,
      modalContainedNodeCount: modalContained.size,
    },
  };
}

function buildChildPresence(nodes: readonly RawSnapshotNode[]): Set<number> {
  const parents = new Set<number>();
  for (const node of nodes) {
    if (node.parentIndex !== undefined) parents.add(node.parentIndex);
  }
  return parents;
}

function readParentState(
  node: RawSnapshotNode,
  states: ReadonlyMap<number, BranchState>,
  onLookup: () => void,
): BranchState | undefined {
  if (node.parentIndex === undefined) return undefined;
  onLookup();
  return states.get(node.parentIndex);
}

function recordHiddenContentHint(
  decision: GeometryDecision,
  parentAnchor: BranchState['anchor'],
  hints: Map<number, { above: boolean; below: boolean }>,
): void {
  if (decision.hiddenContentFrame && parentAnchor) {
    rememberHiddenContentHint(decision.hiddenContentFrame, parentAnchor, hints);
  }
}

function appendFoldedNode(
  node: RawSnapshotNode,
  decision: GeometryDecision,
  parentState: BranchState | undefined,
  kept: IosSnapshotPresentationNode[],
  viewport: Rect,
  options: IosSnapshotFoldOptions,
): { keptIndex?: number; keptDepth: number } {
  let keptIndex = parentState?.keptIndex;
  let keptDepth = parentState?.keptDepth ?? -1;
  if (!decision.isIncluded) return { keptIndex, keptDepth };

  const index = kept.length;
  keptDepth += 1;
  const { hittable: sourceHittable, ...sourceNode } = node;
  kept.push({
    raw: {
      ...sourceNode,
      index,
      depth: keptDepth,
      parentIndex: keptIndex,
      ...foldedHittability(
        sourceHittable,
        node.parentIndex !== undefined,
        decision.effectiveRect,
        node.enabled !== false,
        viewport,
        options,
      ),
    },
    sourceIndex: node.index,
    ...(decision.effectiveRect ? { effectiveRect: decision.effectiveRect } : {}),
  });
  keptIndex = index;
  return { keptIndex, keptDepth };
}

function foldedHittability(
  sourceHittable: RawSnapshotNode['hittable'],
  hasParent: boolean,
  effectiveRect: Rect | undefined,
  enabled: boolean,
  viewport: Rect,
  options: IosSnapshotFoldOptions,
): Partial<Pick<RawSnapshotNode, 'hittable'>> {
  if (options.hittabilityAvailable === false) {
    return sourceHittable === false || !enabled ? { hittable: false } : {};
  }
  return {
    hittable:
      hasParent &&
      sourceHittable === true &&
      isGeometricallyActionable(enabled, effectiveRect, viewport),
  };
}

function nextScrollAnchor(
  decision: GeometryDecision,
  parentAnchor: BranchState['anchor'],
  keptIndex: number | undefined,
): BranchState['anchor'] {
  if (decision.establishesScrollAnchor && keptIndex !== undefined && decision.effectiveRect) {
    return { index: keptIndex, rect: decision.effectiveRect };
  }
  return parentAnchor;
}

function rememberHiddenContentHint(
  frame: Rect,
  anchor: { index: number; rect: Rect },
  hints: Map<number, { above: boolean; below: boolean }>,
): void {
  const hint = hints.get(anchor.index) ?? { above: false, below: false };
  if (frame.y + frame.height <= anchor.rect.y) hint.above = true;
  else if (frame.y >= anchor.rect.y + anchor.rect.height) hint.below = true;
  hints.set(anchor.index, hint);
}

function applyHiddenContentHints(
  hints: ReadonlyMap<number, { above: boolean; below: boolean }>,
  nodes: IosSnapshotPresentationNode[],
): IosSnapshotPresentationNode[] {
  return nodes.map((presentation) => {
    const hint = hints.get(presentation.raw.index);
    if (!hint) return presentation;
    const node = presentation.raw;
    return {
      ...presentation,
      raw: {
        ...node,
        hiddenContentAbove: node.hiddenContentAbove === true || hint.above ? true : undefined,
        hiddenContentBelow: node.hiddenContentBelow === true || hint.below ? true : undefined,
      },
    };
  });
}

function sameRect(left: Rect, right: Rect): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/** A toolbar taller than any bar hosts floating bars over content; its frame is not a bar's frame. */
const MAX_BAR_HEIGHT = 100;
/**
 * How far a tap stays from a floating toolbar's frame, which takes touches outside it. The measured
 * reach follows how the touch is sent, one tap per launch: 19 pt for an XCTest touch, on an
 * iPhone 17 Pro (iOS 27.3) and an iPhone 17 simulator (iOS 27.0), and 29 pt for the simulator's HID
 * tap. The touch's contact size is the likely reason, which is not proven. One value covers both.
 */
const FLOATING_BAR_TOUCH_CLEARANCE = 32;

type FloatingBar = { index: number; area: Rect; frames: Rect[] };

/**
 * Marks each node with the areas over it where a floating toolbar takes touches. `complete` is the
 * whole tree, which scoping or compaction may have reduced to `nodes`. A node that shares a frame
 * with something the bar draws is that bar's own control, wherever the tree lists it. Tree order is
 * drawing order, so a bar listed before a node is beneath it; a scoped tree is renumbered and cannot
 * tell. A tab bar is not marked: it takes no touches outside its frame.
 */
export function markIosFloatingBarAreas(
  nodes: readonly RawSnapshotNode[],
  complete: readonly RawSnapshotNode[] = nodes,
): RawSnapshotNode[] {
  const bars = collectFloatingBars(complete);
  if (bars.length === 0) return [...nodes];
  const childrenByParent = collectChildrenByParent(complete);
  return nodes.map((node) => {
    const { rect } = node;
    if (!isPositiveFiniteRect(rect)) return node;
    const areas = bars
      .filter((bar) => complete !== nodes || bar.index > node.index)
      .filter(({ frames }) => !frames.some((frame) => areRectsApproximatelyEqual(frame, rect)))
      .filter(({ area }) => intersectRects(area, rect))
      .map(({ area }) => area);
    if (areas.length === 0) return node;
    const owners = complete.filter((owner) => areRectsApproximatelyEqual(owner.rect, rect));
    const held = owners.flatMap((owner) => collectSubtreeByParentLinks(owner, childrenByParent));
    const inner = held.flatMap((child) => {
      if (!isPositiveFiniteRect(child.rect) || areRectsApproximatelyEqual(child.rect, rect))
        return [];
      const clipped = intersectRects(rect, child.rect);
      return clipped ? [{ ...child, rect: clipped }] : [];
    });
    return attachSnapshotNodeFloatingBars(
      { ...node },
      owners.length > 0 ? { areas, inner } : { areas },
    );
  });
}

/** Each outermost bar-sized node a toolbar host draws outside its scroll and tab content. */
function collectFloatingBars(nodes: readonly RawSnapshotNode[]): FloatingBar[] {
  const hosts = new Set<number | undefined>();
  const barByIndex = new Map<number | undefined, FloatingBar>();
  for (const node of nodes) {
    const { index, parentIndex } = node;
    const frame = isPositiveFiniteRect(node.rect) ? node.rect : undefined;
    const parentBar = barByIndex.get(parentIndex);
    if (parentBar) {
      barByIndex.set(index, parentBar);
      if (frame) parentBar.frames.push(frame);
    } else if (hostsFloatingBars(node.type, frame, hosts.has(parentIndex))) {
      hosts.add(index);
    } else if (frame && hosts.has(parentIndex) && !isBarContent(node.type)) {
      barByIndex.set(index, { index, area: touchReachOf(frame), frames: [frame] });
    }
  }
  return [...new Set(barByIndex.values())];
}

/** A toolbar host, or a layout wrapper inside one, which can report no frame at all. */
function hostsFloatingBars(type: string | undefined, frame: Rect | undefined, inHost: boolean) {
  if (frame && frame.height <= MAX_BAR_HEIGHT) return false;
  if (inHost) return !isBarContent(type);
  return frame !== undefined && normalizeType(type ?? '') === 'toolbar';
}

/** What a toolbar host can present that is not one of its bars. */
function isBarContent(type: string | undefined): boolean {
  return normalizeType(type ?? '') === 'tabbar' || isScrollableSnapshotType(type);
}

function touchReachOf({ x, y, width, height }: Rect): Rect {
  const reach = FLOATING_BAR_TOUCH_CLEARANCE;
  return { x: x - reach, y: y - reach, width: width + 2 * reach, height: height + 2 * reach };
}

/**
 * Keeps on each row without an identifier the identified control that `maximumDepth` cut from it.
 * `complete` is the whole tree. A row that has no single counterpart there keeps none.
 */
export function markIosCutControls(
  nodes: readonly RawSnapshotNode[],
  complete: readonly RawSnapshotNode[] | undefined,
  maximumDepth: number | null,
): RawSnapshotNode[] {
  if (!complete || maximumDepth === null) return [...nodes];
  const childrenByParent = collectChildrenByParent(complete);
  const counterparts = new Map<string, RawSnapshotNode | null>();
  for (const node of complete) {
    const key = capturedIdentity(node);
    counterparts.set(key, counterparts.has(key) ? null : node);
  }
  return nodes.map((node) => {
    const owner = node.identifier?.trim() ? null : counterparts.get(capturedIdentity(node));
    if (!owner) return node;
    const control = findSameFrameControl(
      owner,
      (parent) => childrenByParent.get(parent.index) ?? [],
    );
    const deepestKept = depthOf(owner) + maximumDepth - depthOf(node);
    if (!control?.identifier?.trim() || depthOf(control) <= deepestKept) return node;
    return withSnapshotNodeCutControl(node, control);
  });
}

function depthOf(node: RawSnapshotNode): number {
  return node.depth ?? 0;
}

function capturedIdentity({ type, identifier, label, value, rect }: RawSnapshotNode): string {
  return JSON.stringify([
    type,
    identifier,
    label,
    value,
    rect && [rect.x, rect.y, rect.width, rect.height],
  ]);
}
