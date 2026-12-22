import type { RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import { normalizeType } from '@agent-device/contracts/snapshot';
import { isPositiveFiniteRect, rectContains } from '@agent-device/kernel/rect';
import { isScrollableSnapshotType } from './tree.ts';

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
