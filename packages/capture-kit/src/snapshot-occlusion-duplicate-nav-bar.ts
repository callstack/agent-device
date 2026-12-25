import type { RawSnapshotNode, Rect, SnapshotNode } from '@agent-device/kernel/snapshot';
import { normalizeRect } from '@agent-device/kernel/rect-center';
import { snapshotNodeKindIncludesAny as nodeKindIncludesAny } from '@agent-device/contracts/snapshot';

const NAVIGATION_BAR_KIND_FRAGMENTS = ['navigationbar'];
const SEARCH_FIELD_KIND_FRAGMENTS = ['searchfield'];
const BUTTON_KIND_FRAGMENTS = ['button'];
const DUPLICATE_NAV_BAR_SPAN_TOLERANCE_PT = 0.5;

export type DuplicateNavBarLookup = {
  byIndex: ReadonlyMap<number, SnapshotNode>;
  childrenByParent: ReadonlyMap<number, readonly SnapshotNode[]>;
};

/**
 * Remote iOS views (for example `FamilyActivityPicker` inside `_UIRemoteView`) can emit a
 * duplicate copy of the same navigation bar later in the accessibility tree at the same top-left
 * origin and width (either matching height or collapsed from large-title to inline height after
 * scrolling). Exempt that duplicate so it does not mark the earlier bar's own controls (`Cancel`,
 * `Done`, title) as covered by the bar itself.
 *
 * A stacked presentation's navigation bar keeps covering when its label differs, is empty, sits at
 * a different top-left origin/width, or introduces bar buttons absent from the target bar.
 */
export function isDuplicateOfTargetNavigationBar(
  candidate: RawSnapshotNode,
  candidateRect: Rect,
  target: RawSnapshotNode,
  lookup: DuplicateNavBarLookup,
): boolean {
  if (!nodeKindIncludesAny(candidate, NAVIGATION_BAR_KIND_FRAGMENTS)) return false;
  const candidateLabel = normalizeNavigationBarLabel(candidate.label);
  if (!candidateLabel) return false;
  const targetNavBar = enclosingNavigationBar(target, lookup.byIndex);
  if (!targetNavBar) return false;
  if (normalizeNavigationBarLabel(targetNavBar.label) !== candidateLabel) return false;
  const targetNavBarRect = positiveRect(targetNavBar.rect);
  if (!targetNavBarRect || !sharesNavigationBarSpan(targetNavBarRect, candidateRect)) return false;
  const candidateButtons = navigationBarActionButtonLabels(candidate, lookup.childrenByParent);
  if (candidateButtons.size === 0) return true;
  const targetButtons = navigationBarActionButtonLabels(targetNavBar, lookup.childrenByParent);
  for (const label of candidateButtons) {
    if (!targetButtons.has(label)) return false;
  }
  return true;
}

export function enclosingNavigationBar(
  target: RawSnapshotNode,
  byIndex: ReadonlyMap<number, SnapshotNode>,
): RawSnapshotNode | undefined {
  let current: RawSnapshotNode | undefined = target;
  const visited = new Set<number>();
  while (current && !visited.has(current.index)) {
    if (nodeKindIncludesAny(current, NAVIGATION_BAR_KIND_FRAGMENTS)) return current;
    visited.add(current.index);
    current =
      typeof current.parentIndex === 'number' ? byIndex.get(current.parentIndex) : undefined;
  }
  return undefined;
}

function normalizeNavigationBarLabel(label: string | undefined): string | null {
  const trimmed = label?.trim().replaceAll(/\s+/g, ' ').toLowerCase();
  return trimmed ? trimmed : null;
}

function sharesNavigationBarSpan(left: Rect, right: Rect): boolean {
  return (
    Math.abs(left.x - right.x) <= DUPLICATE_NAV_BAR_SPAN_TOLERANCE_PT &&
    Math.abs(left.y - right.y) <= DUPLICATE_NAV_BAR_SPAN_TOLERANCE_PT &&
    Math.abs(left.width - right.width) <= DUPLICATE_NAV_BAR_SPAN_TOLERANCE_PT
  );
}

function navigationBarActionButtonLabels(
  bar: RawSnapshotNode,
  childrenByParent: ReadonlyMap<number, readonly SnapshotNode[]>,
): Set<string> {
  const labels = new Set<string>();
  const stack = [...(childrenByParent.get(bar.index) ?? [])];
  const visited = new Set<number>([bar.index]);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (visited.has(node.index)) continue;
    visited.add(node.index);
    if (nodeKindIncludesAny(node, SEARCH_FIELD_KIND_FRAGMENTS)) continue;
    if (nodeKindIncludesAny(node, BUTTON_KIND_FRAGMENTS)) {
      labels.add(normalizeNavigationBarLabel(node.label) ?? '');
      continue;
    }
    const children = childrenByParent.get(node.index);
    if (children) stack.push(...children);
  }
  return labels;
}

function positiveRect(rect: RawSnapshotNode['rect']): Rect | null {
  const normalized = normalizeRect(rect);
  return normalized && normalized.width > 0 && normalized.height > 0 ? normalized : null;
}
