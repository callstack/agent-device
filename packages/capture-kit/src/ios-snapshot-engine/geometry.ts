import type { Rect, RawSnapshotNode, SnapshotQualityNote } from '@agent-device/kernel/snapshot';
import {
  isGeometricallyActionable,
  isPositiveFiniteRect,
  rectContains,
} from '@agent-device/kernel/rect';
import { normalizeType } from '@agent-device/contracts/snapshot';
import { validateIosSnapshotGraph } from './graph.ts';
import {
  collectModalContainedIndexes,
  rootTraversal,
  traversalDecision,
  type BranchState,
  type GeometryDecision,
} from './geometry-policy.ts';
import { isScrollableSnapshotType } from './tree.ts';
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

/** A bar is at most this share of its host's height; a taller descendant is another layout container. */
const MAX_BAR_HEIGHT_SHARE = 0.25;

/**
 * Records `floatingBarRect` on every node a floating toolbar draws. UIKit hosts a floating toolbar in
 * a container that spans the content behind it, so the toolbar's own frame says nothing about where
 * the bar is: the outermost bar-sized descendant does. Compaction drops that descendant for a search
 * bar, so this runs on the tree the capture delivered.
 *
 * A toolbar that encloses no scroll container is an ordinary bar, and a tab bar is not a toolbar's
 * control even when the same host presents it.
 */
export function annotateIosFloatingBars(nodes: readonly RawSnapshotNode[]): RawSnapshotNode[] {
  const hosts = nodes.filter((node) => isFloatingToolbarHost(node, nodes));
  if (hosts.length === 0) return [...nodes];
  const hostRects = new Map(hosts.map((host) => [host.index, host.rect!]));
  const byIndex = new Map(nodes.map((node) => [node.index, node]));
  return nodes.map((node) => {
    const floatingBarRect = floatingBarRectOf(node, byIndex, hostRects);
    return floatingBarRect ? { ...node, floatingBarRect } : node;
  });
}

function isFloatingToolbarHost(node: RawSnapshotNode, nodes: readonly RawSnapshotNode[]): boolean {
  if (normalizeType(node.type ?? '') !== 'toolbar') return false;
  const rect = node.rect;
  if (!isPositiveFiniteRect(rect)) return false;
  return nodes.some(
    (other) =>
      isScrollableSnapshotType(other.type) &&
      isPositiveFiniteRect(other.rect) &&
      rectContains(rect, other.rect),
  );
}

function floatingBarRectOf(
  node: RawSnapshotNode,
  byIndex: ReadonlyMap<number, RawSnapshotNode>,
  hostRects: ReadonlyMap<number, Rect>,
): Rect | undefined {
  const path: RawSnapshotNode[] = [];
  const visited = new Set<number>();
  let current: RawSnapshotNode | undefined = node;
  while (current && !visited.has(current.index)) {
    visited.add(current.index);
    const hostRect = hostRects.get(current.index);
    if (hostRect) return outermostBarRect(path, hostRect);
    if (normalizeType(current.type ?? '') === 'tabbar') return undefined;
    path.push(current);
    current = current.parentIndex === undefined ? undefined : byIndex.get(current.parentIndex);
  }
  return undefined;
}

function outermostBarRect(path: readonly RawSnapshotNode[], hostRect: Rect): Rect | undefined {
  return path
    .filter(
      ({ rect }) =>
        isPositiveFiniteRect(rect) && rect.height <= hostRect.height * MAX_BAR_HEIGHT_SHARE,
    )
    .at(-1)?.rect;
}
