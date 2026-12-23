import {
  snapshotRefBodies,
  type Point,
  type Rect,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import { intersectRects } from '@agent-device/kernel/rect';
import {
  areRectsApproximatelyEqual,
  normalizeRect,
  pointInsideRect,
  readSnapshotNodeInteractionBounds,
} from '@agent-device/kernel/rect-center';
import { isSemanticTouchTarget } from './touch-semantics.ts';

export type InteractionTouchPointResolution =
  | { kind: 'resolved'; point: Point; strategy: 'center' | 'parent-owned' }
  /**
   * The descendants that own the blocked area: `competitorCount` is the total, and
   * `competitorRefs` names them as far as the capture made that possible.
   */
  | { kind: 'blocked'; competitorCount: number; competitorRefs: string[] }
  /** Every usable point of the target is within a floating toolbar's touch area. */
  | { kind: 'floating-bar'; barRect: Rect }
  | { kind: 'invalid' };

const MIN_COMPETITOR_CLEARANCE = 12;
const MAX_PARENT_EDGE_CLEARANCE = 12;
/**
 * How far a tap stays from the frame of a floating iOS toolbar, which takes touches outside that
 * frame. Measured on an iPhone 17 Pro (iOS 27.3) above a bar at y 798: a touch at y 778 reached the
 * row and one at y 779 reached the bar, so the bar claims about 19 pt. The rest is margin, up to the
 * 23.6 pt contact radius UIKit reported for the touch. That the radius causes the claim is likely
 * and not proven.
 */
const FLOATING_BAR_TOUCH_CLEARANCE = 24;

type TouchObstacle = { rect: Rect; clearance: number };
type InteractiveDescendantRect = TouchObstacle & { ref?: string; index: number };
type RankedPoint = { point: Point; distanceSquared: number; clearance: number };

export function resolveInteractionTouchPoint(
  nodes: readonly SnapshotNode[],
  node: SnapshotNode,
  options: { parentOwnedBounds?: readonly Rect[] } = {},
): InteractionTouchPointResolution {
  const area = resolveTouchArea(node);
  if (!area) return { kind: 'invalid' };
  const { targetRect, inputRect, center } = area;

  const competitors = collectInteractiveDescendantRects(nodes, node, targetRect);
  const bars = collectFloatingBars(nodes, node);
  if (competitors.length === 0 && bars.every((bar) => isClearOf(center, bar))) {
    return { kind: 'resolved', point: center, strategy: 'center' };
  }

  const searchRect = (options.parentOwnedBounds ?? []).reduce<Rect | undefined>(
    (current, bound) => (current ? intersectRects(current, bound) : undefined),
    inputRect,
  );
  const findPoint = (obstacles: readonly TouchObstacle[]) =>
    searchRect ? findNearestParentOwnedPoint(targetRect, searchRect, center, obstacles) : null;
  const point = findPoint([...competitors, ...bars]);
  if (!point) {
    const ownPoint = competitors.length === 0 ? center : findPoint(competitors);
    const bar = ownPoint && bars.find((candidate) => !isClearOf(ownPoint, candidate));
    if (bar) return { kind: 'floating-bar', barRect: bar.rect };
    return {
      kind: 'blocked',
      competitorRefs: snapshotRefBodies(competitors),
      competitorCount: competitors.length,
    };
  }
  return { kind: 'resolved', point, strategy: 'parent-owned' };
}

type TouchArea = { targetRect: Rect; inputRect: Rect; center: Point };

/** The part of the target that takes input, with its center. Null when the target has no usable one. */
function resolveTouchArea(node: SnapshotNode): TouchArea | null {
  const targetRect = normalizeRect(node.rect);
  if (!targetRect || !hasArea(targetRect)) return null;
  const inputBounds = readSnapshotNodeInteractionBounds(node);
  const inputRect = inputBounds ? intersectRects(targetRect, inputBounds) : targetRect;
  if (!inputRect || !hasArea(inputRect)) return null;
  const center = pointInsideRect(inputRect);
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return null;
  return { targetRect, inputRect, center };
}

function hasArea(rect: Rect): boolean {
  return rect.width > 0 && rect.height > 0;
}

function collectInteractiveDescendantRects(
  nodes: readonly SnapshotNode[],
  node: SnapshotNode,
  targetRect: Rect,
): InteractiveDescendantRect[] {
  const byIndex = new Map(nodes.map((candidate) => [candidate.index, candidate]));
  return (
    nodes
      .filter((candidate) => candidate.index !== node.index)
      .filter((candidate) => isDescendantOf(candidate, node, byIndex))
      // Deliberately use semantic roles, not `hittable`: iOS commonly marks
      // static text hittable, and treating that as a competing control would
      // erase the parent-owned text region we need to preserve.
      .filter(isSemanticTouchTarget)
      .flatMap((candidate) => {
        const rect = normalizeRect(candidate.rect);
        if (!rect || areRectsApproximatelyEqual(rect, targetRect)) return [];
        const clipped = intersectRects(rect, targetRect);
        return clipped
          ? [
              {
                ref: candidate.ref,
                index: candidate.index,
                rect: clipped,
                clearance: MIN_COMPETITOR_CLEARANCE,
              },
            ]
          : [];
      })
      .sort((left, right) => left.index - right.index)
  );
}

/** The floating toolbars drawn over the target. Tree order is drawing order, as for occlusion. */
function collectFloatingBars(nodes: readonly SnapshotNode[], node: SnapshotNode): TouchObstacle[] {
  if (node.floatingBarRect) return [];
  const drawnLater = nodes.filter(
    (candidate) => candidate.floatingBarRect !== undefined && candidate.index > node.index,
  );
  if (drawnLater.length === 0) return [];
  const byIndex = new Map(nodes.map((candidate) => [candidate.index, candidate]));
  return drawnLater
    .filter((candidate) => !isDescendantOf(candidate, node, byIndex))
    .map((candidate) => ({
      rect: candidate.floatingBarRect!,
      clearance: FLOATING_BAR_TOUCH_CLEARANCE,
    }));
}

export function isDescendantOf(
  candidate: SnapshotNode,
  ancestor: SnapshotNode,
  byIndex: ReadonlyMap<number, SnapshotNode>,
): boolean {
  const visited = new Set<number>();
  let current = candidate;
  while (typeof current.parentIndex === 'number' && !visited.has(current.index)) {
    visited.add(current.index);
    if (current.parentIndex === ancestor.index) return true;
    const parent = byIndex.get(current.parentIndex);
    if (!parent) return false;
    current = parent;
  }
  return false;
}

/**
 * Finds the smallest deterministic move away from the historical center that
 * leaves enough clearance from the parent edge and every independently
 * interactive descendant. Candidate axes come from every geometry boundary,
 * so any usable free region contributes at least one point without a pixel
 * scan or device round trip.
 */
function findNearestParentOwnedPoint(
  targetRect: Rect,
  searchRect: Rect,
  center: Point,
  obstacles: readonly TouchObstacle[],
): Point | null {
  const parentEdgeClearance = resolveParentEdgeClearance(targetRect);
  const xCandidates = candidateAxisCoordinates(
    searchRect.x,
    searchRect.width,
    center.x,
    obstacles.map(({ rect, clearance }) => ({ from: rect.x, to: rect.x + rect.width, clearance })),
    parentEdgeClearance,
  );
  const yCandidates = candidateAxisCoordinates(
    searchRect.y,
    searchRect.height,
    center.y,
    obstacles.map(({ rect, clearance }) => ({ from: rect.y, to: rect.y + rect.height, clearance })),
    parentEdgeClearance,
  );

  const rankedPoints = xCandidates.flatMap((x) =>
    yCandidates.flatMap((y) => {
      const point = { x: Math.round(x), y: Math.round(y) };
      if (
        point.x < searchRect.x ||
        point.x >= searchRect.x + searchRect.width ||
        point.y < searchRect.y ||
        point.y >= searchRect.y + searchRect.height
      )
        return [];
      const ranked = rankParentOwnedPoint(
        point,
        targetRect,
        center,
        obstacles,
        parentEdgeClearance,
      );
      return ranked ? [ranked] : [];
    }),
  );
  return rankedPoints.sort(compareRankedPoints)[0]?.point ?? null;
}

function rankParentOwnedPoint(
  point: Point,
  targetRect: Rect,
  center: Point,
  obstacles: readonly TouchObstacle[],
  parentEdgeClearance: number,
): RankedPoint | null {
  const parentEdge = Math.min(
    point.x - targetRect.x,
    targetRect.x + targetRect.width - point.x,
    point.y - targetRect.y,
    targetRect.y + targetRect.height - point.y,
  );
  if (parentEdge < parentEdgeClearance) return null;
  if (!obstacles.every((obstacle) => isClearOf(point, obstacle))) return null;
  const distanceSquared = (point.x - center.x) ** 2 + (point.y - center.y) ** 2;
  return {
    point,
    distanceSquared,
    clearance: Math.min(parentEdge, ...obstacles.map(({ rect }) => distanceToRect(point, rect))),
  };
}

function compareRankedPoints(left: RankedPoint, right: RankedPoint): number {
  return (
    left.distanceSquared - right.distanceSquared ||
    right.clearance - left.clearance ||
    left.point.y - right.point.y ||
    left.point.x - right.point.x
  );
}

function candidateAxisCoordinates(
  origin: number,
  size: number,
  center: number,
  obstacles: readonly { from: number; to: number; clearance: number }[],
  parentEdgeClearance: number,
): number[] {
  const min = origin + parentEdgeClearance;
  const max = Math.min(origin + size - parentEdgeClearance, Math.ceil(origin + size) - 1);
  if (min > max) return [];
  const obstacleEdges = obstacles.flatMap(({ from, to }) => [from, to]);
  const boundaries = [...new Set([origin, origin + size, ...obstacleEdges])].sort((a, b) => a - b);
  const candidates = new Set<number>([center, min, max]);
  for (const { from, to, clearance } of obstacles) {
    for (const edge of [from, to]) {
      candidates.add(edge - clearance);
      candidates.add(edge + clearance);
    }
  }
  for (let index = 1; index < boundaries.length; index += 1) {
    candidates.add((boundaries[index - 1]! + boundaries[index]!) / 2);
  }
  return [...candidates].filter((value) => value >= min && value <= max).sort((a, b) => a - b);
}

function isClearOf(point: Point, { rect, clearance }: TouchObstacle): boolean {
  return distanceToRect(point, rect) >= clearance;
}

function distanceToRect(point: Point, rect: Rect): number {
  const dx = point.x < rect.x ? rect.x - point.x : Math.max(0, point.x - (rect.x + rect.width));
  const dy = point.y < rect.y ? rect.y - point.y : Math.max(0, point.y - (rect.y + rect.height));
  return Math.max(dx, dy);
}

function resolveParentEdgeClearance(targetRect: Rect): number {
  const shortAxis = Math.min(targetRect.width, targetRect.height);
  return Math.max(0, Math.min(MAX_PARENT_EDGE_CLEARANCE, Math.floor(shortAxis / 2) - 1));
}
