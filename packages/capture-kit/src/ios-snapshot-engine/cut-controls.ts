import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import {
  areRectsApproximatelyEqual,
  attachSnapshotNodeCutControls,
} from '@agent-device/kernel/rect-center';
import { collectChildrenByParent, collectSubtreeByParentLinks } from './tree.ts';

/**
 * Keeps on each node the descendants with its frame that `maximumDepth` cut from `nodes`. A node
 * that has no single counterpart in the `complete` tree keeps none.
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
    const key = identityOf(node);
    counterparts.set(key, counterparts.has(key) ? null : node);
  }
  return nodes.map((node) => {
    const owner = counterparts.get(identityOf(node));
    if (!owner) return node;
    const deepestKept = depthOf(owner) + maximumDepth - depthOf(node);
    const controls = collectSubtreeByParentLinks(owner, childrenByParent).filter(
      (child) => depthOf(child) > deepestKept && areRectsApproximatelyEqual(child.rect, owner.rect),
    );
    return controls.length > 0 ? attachSnapshotNodeCutControls({ ...node }, controls) : node;
  });
}

function depthOf(node: RawSnapshotNode): number {
  return node.depth ?? 0;
}

function identityOf({ type, identifier, label, value, rect }: RawSnapshotNode): string {
  return JSON.stringify([
    type,
    identifier,
    label,
    value,
    rect && [rect.x, rect.y, rect.width, rect.height],
  ]);
}
