import type { IosSnapshotRequest } from '@agent-device/contracts/ios-snapshot';
import { attachSnapshotCellButtons } from '@agent-device/contracts/snapshot-private-evidence';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';

/** Retain only the identity of a row's button omitted from a depth-limited view. */
export function retainIosCellButtons(
  presented: readonly RawSnapshotNode[],
  complete: readonly RawSnapshotNode[],
  request: IosSnapshotRequest,
): void {
  if (request.projection !== 'regular' || request.depth === null) return;

  // Projection renumbers nodes. Resolve ancestry entirely in the complete tree, where
  // parents precede children, and join only unambiguous cells across the two views.
  const owners = new Map<number, string>();
  const buttons = new Map<string, string | undefined>();
  const ambiguous = new Set<string>();
  for (const node of complete) {
    if (node.type === 'Cell') {
      const key = rowKey(node);
      if (!key || node.identifier?.trim()) continue;
      if (buttons.has(key)) ambiguous.add(key);
      owners.set(node.index, key);
      buttons.set(key, undefined);
      continue;
    }
    const owner = node.parentIndex === undefined ? undefined : owners.get(node.parentIndex);
    if (!owner) continue;
    if (!node.identifier?.trim()) {
      owners.set(node.index, owner);
    } else if (node.type === 'Button' && rowKey(node) === owner) {
      if (buttons.get(owner)) ambiguous.add(owner);
      buttons.set(owner, node.identifier);
    }
  }
  for (const key of ambiguous) buttons.delete(key);
  for (const node of presented) {
    if (node.type !== 'Button') continue;
    const key = rowKey(node);
    if (key) buttons.delete(key);
  }
  attachSnapshotCellButtons(presented, (node) => {
    if (node.type !== 'Cell' || node.identifier?.trim()) return undefined;
    const key = rowKey(node);
    return key ? buttons.get(key) : undefined;
  });
}

// Within one acquisition the label and frame must match exactly.
function rowKey({ label, rect }: RawSnapshotNode): string | undefined {
  if (!label?.trim() || !isPositiveFiniteRect(rect)) return undefined;
  return `${rect.x},${rect.y},${rect.width},${rect.height},${label}`;
}
