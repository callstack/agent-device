import {
  isScrollableNodeLike,
  snapshotNodeKindIncludesAny,
} from '@agent-device/contracts/snapshot';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';

export function sharesSheetPresentation(
  branches: RawSnapshotNode[],
  position: number,
  host: number,
  isOverlay: (node: RawSnapshotNode) => boolean,
  contains: (node: RawSnapshotNode) => boolean,
  toolbar?: RawSnapshotNode,
  focused?: RawSnapshotNode,
) {
  const rect = branches[position]!.rect!;
  const firstScroll = focused ? position : branches.findIndex(isScrollableNodeLike);
  return branches.slice(0, position).every((node, i) => {
    if (i === host) return true;
    const scroll = isScrollableNodeLike(node);
    const bar = node === toolbar || snapshotNodeKindIncludesAny(node, ['navigationbar']);
    if (!scroll && !bar && !toolbar) return true;
    if (i < host && position > host) return false;
    if (scroll && focused) return true;
    if (!contains(node)) return false;
    if (scroll) return node.rect!.y !== rect.y;
    return !bar || (i < firstScroll && isOverlay(node));
  });
}
