import {
  centerOfRect,
  type Point,
  type Rect,
  type RawSnapshotNode,
} from '@agent-device/kernel/snapshot';

const RECT_COMPARE_FIELDS = ['x', 'y', 'width', 'height'] as const;
const RECT_EQUALITY_TOLERANCE = 0.5;

/**
 * The band within which two independently captured rects count as ONE position. Wider than
 * {@link areRectsApproximatelyEqual}'s band, which asks whether two values denote one point: this
 * one asks whether capture rounding counts as motion, and 1 px is the drift a backend's own
 * rounding can produce on a node that never moved.
 */
const CAPTURE_RECT_TOLERANCE_PX = 1;

export function resolveRectCenter(rect: Rect | undefined): { x: number; y: number } | null {
  const normalized = normalizeRect(rect);
  if (!normalized) return null;
  const center = centerOfRect(normalized);
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return null;
  return center;
}

export function normalizeRect(rect: Rect | undefined): Rect | null {
  if (!rect) return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  if (width < 0 || height < 0) return null;
  return { x, y, width, height };
}

export function areRectsApproximatelyEqual(
  left: Rect | undefined,
  right: Rect | undefined,
): boolean {
  if (!left || !right) return false;
  return RECT_COMPARE_FIELDS.every(
    (key) => Math.abs(left[key] - right[key]) <= RECT_EQUALITY_TOLERANCE,
  );
}

/**
 * Whether two observations put a target at the SAME POSITION — the one rule that decides whether
 * capture rounding counts as motion, for every comparison of rects captured at different instants.
 *
 * Normalizes through {@link normalizeRect} first, so a rect that reports no position (absent,
 * non-finite, inverted) never compares equal to anything: absence is the surface having changed
 * under the point, never agreement.
 */
export function areCapturedRectsAtSamePosition(
  first: Rect | undefined,
  second: Rect | undefined,
): boolean {
  const left = normalizeRect(first);
  const right = normalizeRect(second);
  if (!left || !right) return false;
  return RECT_COMPARE_FIELDS.every(
    (key) => Math.abs(left[key] - right[key]) <= CAPTURE_RECT_TOLERANCE_PX,
  );
}

/**
 * Whether `nested` lies inside `container` once the band of
 * {@link areCapturedRectsAtSamePosition} absorbs capture rounding at each edge. The rects are
 * observations captured at different instants, so the same normalization applies.
 */
export function isCapturedRectWithin(
  nested: Rect | undefined,
  container: Rect | undefined,
): boolean {
  const inner = normalizeRect(nested);
  const outer = normalizeRect(container);
  if (!inner || !outer) return false;
  return (
    inner.x >= outer.x - CAPTURE_RECT_TOLERANCE_PX &&
    inner.y >= outer.y - CAPTURE_RECT_TOLERANCE_PX &&
    inner.x + inner.width <= outer.x + outer.width + CAPTURE_RECT_TOLERANCE_PX &&
    inner.y + inner.height <= outer.y + outer.height + CAPTURE_RECT_TOLERANCE_PX
  );
}

export function pointInsideRect(rect: Rect): Point {
  return {
    x: interiorCoordinate(rect.x, rect.width),
    y: interiorCoordinate(rect.y, rect.height),
  };
}

export function interiorCoordinate(origin: number, size: number): number {
  const min = Math.ceil(origin);
  const max = Math.ceil(origin + size) - 1;
  if (min > max) return origin + size / 2;
  return Math.round(Math.min(max, Math.max(min, origin + size / 2)));
}

const nodeInteractionBounds = Symbol('snapshotNodeInteractionBounds');
const nodeFloatingBars = Symbol('snapshotNodeFloatingBars');
const nodeCutControl = Symbol('snapshotNodeCutControl');
const PRIVATE_FACTS = [nodeInteractionBounds, nodeFloatingBars, nodeCutControl] as const;
type NodeWithPrivateFacts = RawSnapshotNode & {
  [nodeInteractionBounds]?: Rect;
  [nodeFloatingBars]?: SnapshotNodeFloatingBars;
  [nodeCutControl]?: RawSnapshotNode;
};

/** Enumerable symbols survive node spreads while staying outside JSON snapshot output. */
export function attachSnapshotNodeInteractionBounds<T extends RawSnapshotNode>(
  node: T,
  bounds: Rect,
): T {
  Object.defineProperty(node, nodeInteractionBounds, { value: bounds, enumerable: true });
  return node;
}

export function readSnapshotNodeInteractionBounds(node: RawSnapshotNode): Rect | undefined {
  return (node as NodeWithPrivateFacts)[nodeInteractionBounds];
}

/** What a floating bar means for one node, kept the same way as its input bounds. */
export type SnapshotNodeFloatingBars = Readonly<{
  /** Where over this node a bar takes touches. */
  areas: readonly Rect[];
  /**
   * What the complete tree holds under every node with this frame, clipped to it. The presented tree
   * may lack them. Absent when no node there has this frame, so nothing is known about its children.
   */
  inner?: readonly RawSnapshotNode[];
}>;

export function attachSnapshotNodeFloatingBars<T extends RawSnapshotNode>(
  node: T,
  bars: SnapshotNodeFloatingBars,
): T {
  Object.defineProperty(node, nodeFloatingBars, { value: bars, enumerable: true });
  return node;
}

export function readSnapshotNodeFloatingBars(
  node: RawSnapshotNode,
): SnapshotNodeFloatingBars | undefined {
  return (node as NodeWithPrivateFacts)[nodeFloatingBars];
}

/**
 * Keeps on a row the control that a depth limit cut from it, kept the same way as its input bounds.
 * A press of the row in the whole tree resolves to this control.
 */
export function withSnapshotNodeCutControl<T extends RawSnapshotNode>(
  node: T,
  control: RawSnapshotNode | undefined,
): T {
  if (control === readSnapshotNodeCutControl(node)) return node;
  return { ...node, [nodeCutControl]: control };
}

export function readSnapshotNodeCutControl(
  node: Partial<RawSnapshotNode>,
): RawSnapshotNode | undefined {
  return (node as NodeWithPrivateFacts)[nodeCutControl];
}

/** structuredClone omits symbol properties, so cloned session nodes need their private facts restored. */
export function copySnapshotNodePrivateFacts(
  source: readonly RawSnapshotNode[],
  target: readonly RawSnapshotNode[],
): void {
  for (const [index, node] of source.entries()) {
    const copy = target[index];
    if (!copy) continue;
    for (const fact of PRIVATE_FACTS) {
      const value = (node as NodeWithPrivateFacts)[fact];
      if (value) Object.defineProperty(copy, fact, { value, enumerable: true });
    }
  }
}

/**
 * The control a touch on `node` reaches: the end of the chain where each step has exactly one
 * hittable child with the node's frame. Null when the first step has none, or several.
 */
export function findSameFrameControl<T extends RawSnapshotNode>(
  node: T,
  childrenOf: (node: T) => readonly T[],
): T | null {
  const frame = normalizeRect(node.rect);
  if (!frame) return null;
  let current = node;
  const visited = new Set<number>();
  while (!visited.has(current.index)) {
    visited.add(current.index);
    const [child, ...others] = childrenOf(current).filter(
      (candidate) =>
        candidate.hittable &&
        areRectsApproximatelyEqual(normalizeRect(candidate.rect) ?? undefined, frame),
    );
    if (!child || others.length > 0) break;
    current = child;
  }
  return current === node ? null : current;
}
