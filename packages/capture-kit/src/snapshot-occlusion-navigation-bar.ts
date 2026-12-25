import type { RawSnapshotNode, Rect, SnapshotNode } from '@agent-device/kernel/snapshot';
import { snapshotNodeKind } from '@agent-device/kernel/snapshot';
import { areRectsApproximatelyEqual, normalizeRect } from '@agent-device/kernel/rect-center';
import { rectContains } from '@agent-device/kernel/rect';
import { snapshotNodeKindIncludesAny as nodeKindIncludesAny } from '@agent-device/contracts/snapshot';

export const TOOLBAR_HOST_KIND_FRAGMENTS = ['toolbar'];
export const NAVIGATION_BAR_KIND_FRAGMENTS = ['navigationbar'];
export const ANONYMOUS_CONTAINER_KINDS = new Set(['element', 'group', 'other']);

export function positiveRect(rect: RawSnapshotNode['rect']): Rect | null {
  const normalized = normalizeRect(rect);
  return normalized && normalized.width > 0 && normalized.height > 0 ? normalized : null;
}

export function isNavigationBarAround(bar: RawSnapshotNode, rect: Rect): boolean {
  const barRect = positiveRect(bar.rect);
  return Boolean(
    barRect &&
    nodeKindIncludesAny(bar, NAVIGATION_BAR_KIND_FRAGMENTS) &&
    rectContains(barRect, rect),
  );
}

/**
 * Exempts two overlays that belong to the target's own enclosing navigation bar rather than a
 * stacked presentation drawn over it:
 * 1. A toolbar framed inside that navigation bar (backs the bar).
 * 2. A later duplicate of that navigation bar (e.g. from `_UIRemoteView` in `FamilyActivityPicker`
 *    after scrolling) that shares its non-empty label, aligns with its top span without extending
 *    past its height, and draws no controls or text of its own beyond exact repeats (same kind,
 *    label, and rect) already present in the first bar.
 */
export function isTargetNavigationBarChrome(
  candidate: RawSnapshotNode,
  candidateRect: Rect,
  target: RawSnapshotNode,
  neighbourhood: {
    byIndex: ReadonlyMap<number, SnapshotNode>;
    childrenByParent: ReadonlyMap<number, readonly SnapshotNode[]>;
  },
): boolean {
  const isToolbar = nodeKindIncludesAny(candidate, TOOLBAR_HOST_KIND_FRAGMENTS);
  const isNavBar = !isToolbar && nodeKindIncludesAny(candidate, NAVIGATION_BAR_KIND_FRAGMENTS);
  if (!isToolbar && !isNavBar) return false;

  const targetBar = findEnclosingNavigationBar(target, neighbourhood.byIndex);
  if (!targetBar) return false;
  if (isToolbar) return isNavigationBarAround(targetBar, candidateRect);

  const candidateLabel = normalizeBarText(candidate.label);
  if (!candidateLabel || normalizeBarText(targetBar.label) !== candidateLabel) return false;
  const targetBarRect = positiveRect(targetBar.rect);
  if (!targetBarRect || !isDuplicateNavigationBarFrame(targetBarRect, candidateRect)) return false;

  const candidateItems = collectDrawnBarItems(candidate, neighbourhood.childrenByParent);
  if (candidateItems.length === 0) return true;
  const targetItems = collectDrawnBarItems(targetBar, neighbourhood.childrenByParent);
  return candidateItems.every((item) => targetItems.some((first) => repeatsBarItem(item, first)));

  function findEnclosingNavigationBar(
    node: RawSnapshotNode,
    byIndex: ReadonlyMap<number, SnapshotNode>,
  ): RawSnapshotNode | undefined {
    let current: RawSnapshotNode | undefined = node;
    const visited = new Set<number>();
    while (current && !visited.has(current.index)) {
      if (nodeKindIncludesAny(current, NAVIGATION_BAR_KIND_FRAGMENTS)) return current;
      visited.add(current.index);
      current =
        typeof current.parentIndex === 'number' ? byIndex.get(current.parentIndex) : undefined;
    }
    return undefined;
  }

  function normalizeBarText(text: string | undefined): string {
    return text?.trim().replaceAll(/\s+/g, ' ').toLowerCase() ?? '';
  }

  function isDuplicateNavigationBarFrame(firstBarRect: Rect, laterBarRect: Rect): boolean {
    return (
      Math.abs(firstBarRect.x - laterBarRect.x) <= 0.5 &&
      Math.abs(firstBarRect.y - laterBarRect.y) <= 0.5 &&
      Math.abs(firstBarRect.width - laterBarRect.width) <= 0.5 &&
      laterBarRect.height <= firstBarRect.height + 0.5
    );
  }

  function collectDrawnBarItems(
    bar: RawSnapshotNode,
    childrenByParent: ReadonlyMap<number, readonly SnapshotNode[]>,
  ): RawSnapshotNode[] {
    const items: RawSnapshotNode[] = [];
    const stack = [...(childrenByParent.get(bar.index) ?? [])];
    const visited = new Set<number>([bar.index]);
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (visited.has(node.index)) continue;
      visited.add(node.index);
      const children = childrenByParent.get(node.index);
      const isAnonymous = ANONYMOUS_CONTAINER_KINDS.has(snapshotNodeKind(node));
      if (!isAnonymous || node.hittable === true || normalizeBarText(node.label).length > 0) {
        items.push(node);
      }
      if (children) stack.push(...children);
    }
    return items;
  }

  function repeatsBarItem(candidateItem: RawSnapshotNode, firstItem: RawSnapshotNode): boolean {
    if (snapshotNodeKind(candidateItem) !== snapshotNodeKind(firstItem)) return false;
    if (normalizeBarText(candidateItem.label) !== normalizeBarText(firstItem.label)) return false;
    const itemRect = positiveRect(candidateItem.rect);
    const firstRect = positiveRect(firstItem.rect);
    return Boolean(itemRect && firstRect && areRectsApproximatelyEqual(itemRect, firstRect));
  }
}
