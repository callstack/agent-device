import {
  snapshotRefBodies,
  type Point,
  type Rect,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import { containsPoint, intersectRects } from '@agent-device/kernel/rect';
import {
  areRectsApproximatelyEqual,
  attachSnapshotNodeFloatingBars,
  normalizeRect,
  pointInsideRect,
  readSnapshotNodeFloatingBars,
  readSnapshotNodeInteractionBounds,
} from '@agent-device/kernel/rect-center';
import { isSemanticTouchTarget } from './touch-semantics.ts';

export type InteractionTouchPointResolution =
  | { kind: 'resolved'; point: Point; strategy: 'center' | 'parent-owned' | 'beside-bar' }
  /**
   * The descendants that own the blocked area: `competitorCount` is the total, and
   * `competitorRefs` names them as far as the capture made that possible.
   */
  | { kind: 'blocked'; competitorCount: number; competitorRefs: string[] }
  | { kind: 'invalid' };

const MIN_COMPETITOR_CLEARANCE = 12;
const MAX_PARENT_EDGE_CLEARANCE = 12;
/** How close to the target's edge a step out of a floating bar's area may end. */
const BAR_STEP_EDGE_CLEARANCE = 2;

type InteractiveDescendantRect = { ref?: string; index: number; rect: Rect };
type RankedPoint = { point: Point; distanceSquared: number; clearance: number };
type PointClearance = { parentEdge: number; competitor: number };

type TouchPointOptions = {
  parentOwnedBounds?: readonly Rect[];
  /** Whether the touch is a tap, which the input bounds of a SwiftUI Toggle apply to. */
  tap?: boolean;
};

/**
 * Where to touch a target. A tap on a SwiftUI Toggle goes to the visible part of the switch inside it.
 * The Toggle still needs a point of its own, because only a touch there can prove its name.
 */
export function resolveInteractionTouchPoint(
  nodes: readonly SnapshotNode[],
  node: SnapshotNode,
  options: TouchPointOptions = {},
): InteractionTouchPointResolution {
  const own = resolveClearTouchPoint(nodes, node, options);
  const inner = options.tap ? innerSwitchOf(node) : undefined;
  if (own.kind !== 'resolved' || !inner) return own;
  const rect = [node.rect, ...(options.parentOwnedBounds ?? [])].reduce<Rect | undefined>(
    (part, bound) => (part && bound ? intersectRects(part, bound) : undefined),
    inner.rect,
  );
  if (!rect) return { kind: 'invalid' };
  return resolveClearTouchPoint([], { ...inner, rect }, { parentOwnedBounds: [rect] });
}

/** The switch that a tap on a SwiftUI Toggle needs, as a target without a name or other controls. */
export function innerSwitchOf(node: SnapshotNode): SnapshotNode | undefined {
  const bounds = readSnapshotNodeInteractionBounds(node);
  if (!bounds?.tapOnly) return undefined;
  const { tapOnly: _, ...rect } = bounds;
  const inner = { ...node, label: undefined, identifier: undefined, rect };
  const bars = readSnapshotNodeFloatingBars(node);
  return bars?.inner ? attachSnapshotNodeFloatingBars(inner, { ...bars, inner: [] }) : inner;
}

/**
 * The usual touch point, unless a floating bar takes touches there and one step inside the target
 * clears every bar. Without such a step the usual point stands, and the command discloses it through
 * {@link isPointBesideFloatingBar}.
 */
function resolveClearTouchPoint(
  nodes: readonly SnapshotNode[],
  node: SnapshotNode,
  options: TouchPointOptions,
): InteractionTouchPointResolution {
  const usual = resolveUsualTouchPoint(nodes, node, options);
  if (usual.kind !== 'resolved' || !isPointBesideFloatingBar(node, usual.point)) return usual;
  const point = stepClearOfFloatingBars(node, usual.point, options);
  return point ? { kind: 'resolved', point, strategy: 'beside-bar' } : usual;
}

/** Whether a touch within `spread` of the point can land where a floating bar takes touches. */
export function isPointBesideFloatingBar(node: SnapshotNode, point: Point, spread = 0): boolean {
  const areas = readSnapshotNodeFloatingBars(node)?.areas ?? [];
  return areas.some(
    ({ x, y, width, height }) =>
      point.x >= x - spread &&
      point.x <= x + width + spread &&
      point.y >= y - spread &&
      point.y <= y + height + spread,
  );
}

function stepClearOfFloatingBars(
  node: SnapshotNode,
  from: Point,
  options: TouchPointOptions,
): Point | undefined {
  const targetRect = normalizeRect(node.rect);
  const bars = readSnapshotNodeFloatingBars(node);
  if (!targetRect || !bars?.inner) return undefined;
  const controls = bars.inner
    .filter(isSemanticTouchTarget)
    .flatMap(({ rect }) => (rect ? [{ rect }] : []));
  return bars.areas
    .flatMap(({ x, y, width, height }) => [
      { x: from.x, y: Math.ceil(y) - 1 },
      { x: from.x, y: Math.floor(y + height) + 1 },
      { x: Math.ceil(x) - 1, y: from.y },
      { x: Math.floor(x + width) + 1, y: from.y },
    ])
    .filter((point) => !isPointBesideFloatingBar(node, point))
    .filter((point) =>
      (options.parentOwnedBounds ?? []).every((bound) => containsPoint(bound, point.x, point.y)),
    )
    .flatMap(
      (point) =>
        rankParentOwnedPoint(point, targetRect, from, controls, BAR_STEP_EDGE_CLEARANCE) ?? [],
    )
    .sort(compareRankedPoints)[0]?.point;
}

function resolveUsualTouchPoint(
  nodes: readonly SnapshotNode[],
  node: SnapshotNode,
  options: TouchPointOptions,
): InteractionTouchPointResolution {
  const targetRect = normalizeRect(node.rect);
  if (!targetRect || !hasArea(targetRect)) return { kind: 'invalid' };
  const inputBounds = readSnapshotNodeInteractionBounds(node);
  const inputRect =
    inputBounds && !inputBounds.tapOnly ? intersectRects(targetRect, inputBounds) : targetRect;
  if (!inputRect || !hasArea(inputRect)) return { kind: 'invalid' };
  const center = pointInsideRect(inputRect);
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return { kind: 'invalid' };

  const competitors = collectInteractiveDescendantRects(nodes, node, targetRect);
  if (competitors.length === 0) {
    return { kind: 'resolved', point: center, strategy: 'center' };
  }

  const searchRect = (options.parentOwnedBounds ?? []).reduce<Rect | undefined>(
    (current, bound) => (current ? intersectRects(current, bound) : undefined),
    inputRect,
  );
  const point = searchRect
    ? findNearestParentOwnedPoint(targetRect, searchRect, center, competitors)
    : null;
  if (!point) {
    return {
      kind: 'blocked',
      competitorRefs: snapshotRefBodies(competitors),
      competitorCount: competitors.length,
    };
  }
  return { kind: 'resolved', point, strategy: 'parent-owned' };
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
        return clipped ? [{ ref: candidate.ref, index: candidate.index, rect: clipped }] : [];
      })
      .sort((left, right) => left.index - right.index)
  );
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
  competitors: readonly InteractiveDescendantRect[],
): Point | null {
  const parentEdgeClearance = resolveParentEdgeClearance(targetRect);
  const xCandidates = candidateAxisCoordinates(
    searchRect.x,
    searchRect.width,
    center.x,
    competitors.flatMap(({ rect }) => [rect.x, rect.x + rect.width]),
    parentEdgeClearance,
  );
  const yCandidates = candidateAxisCoordinates(
    searchRect.y,
    searchRect.height,
    center.y,
    competitors.flatMap(({ rect }) => [rect.y, rect.y + rect.height]),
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
        competitors,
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
  competitors: readonly { rect: Rect }[],
  parentEdgeClearance: number,
): RankedPoint | null {
  const clearance = pointClearance(point, targetRect, competitors);
  if (
    clearance.parentEdge < parentEdgeClearance ||
    clearance.competitor < MIN_COMPETITOR_CLEARANCE
  ) {
    return null;
  }
  const distanceSquared = (point.x - center.x) ** 2 + (point.y - center.y) ** 2;
  return {
    point,
    distanceSquared,
    clearance: Math.min(clearance.parentEdge, clearance.competitor),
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
  obstacleEdges: readonly number[],
  parentEdgeClearance: number,
): number[] {
  const min = origin + parentEdgeClearance;
  const max = Math.min(origin + size - parentEdgeClearance, Math.ceil(origin + size) - 1);
  if (min > max) return [];
  const boundaries = [...new Set([origin, origin + size, ...obstacleEdges])].sort((a, b) => a - b);
  const candidates = new Set<number>([center, min, max]);
  for (const edge of obstacleEdges) {
    candidates.add(edge - MIN_COMPETITOR_CLEARANCE);
    candidates.add(edge + MIN_COMPETITOR_CLEARANCE);
  }
  for (let index = 1; index < boundaries.length; index += 1) {
    candidates.add((boundaries[index - 1]! + boundaries[index]!) / 2);
  }
  return [...candidates].filter((value) => value >= min && value <= max).sort((a, b) => a - b);
}

function pointClearance(
  point: Point,
  targetRect: Rect,
  competitors: readonly { rect: Rect }[],
): PointClearance {
  const parentEdge = Math.min(
    point.x - targetRect.x,
    targetRect.x + targetRect.width - point.x,
    point.y - targetRect.y,
    targetRect.y + targetRect.height - point.y,
  );
  let competitor = Number.POSITIVE_INFINITY;
  for (const { rect } of competitors) {
    const dx = point.x < rect.x ? rect.x - point.x : Math.max(0, point.x - (rect.x + rect.width));
    const dy = point.y < rect.y ? rect.y - point.y : Math.max(0, point.y - (rect.y + rect.height));
    competitor = Math.min(competitor, Math.max(dx, dy));
  }
  return { parentEdge, competitor };
}

function resolveParentEdgeClearance(targetRect: Rect): number {
  const shortAxis = Math.min(targetRect.width, targetRect.height);
  return Math.max(0, Math.min(MAX_PARENT_EDGE_CLEARANCE, Math.floor(shortAxis / 2) - 1));
}
