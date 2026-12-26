import type { Rect, SnapshotCaptureBackend, SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { createSnapshotVisibility, isViewportRootNode } from '@agent-device/contracts/snapshot';
import { areCapturedRectsAtSamePosition } from '@agent-device/kernel/rect-center';

export type StableCaptureSignal = {
  captureBackend?: SnapshotCaptureBackend;
  nodes: SignalNode[];
};
type SignalNode = { identity: string; rect?: Rect };

export function stableCaptureSignal(
  snapshot: Pick<SnapshotState, 'backend' | 'nodes' | 'snapshotQuality'>,
  isIgnored?: (node: SnapshotNode) => boolean,
): StableCaptureSignal {
  const captureBackend = snapshot.snapshotQuality?.backend;
  // XCTest backends can retain offscreen descendants. Settle compares their visible semantic
  // projection so internal scroll churn does not restart the quiet window.
  const filtered = isIgnored ? withoutIgnoredSubtrees(snapshot.nodes, isIgnored) : snapshot.nodes;
  const source = snapshot.backend === 'xctest' ? stableVisibleXCTestNodes(filtered) : filtered;
  const nodes = source.map(stableCaptureNodeSignal);
  nodes.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return { captureBackend, nodes };
}

export function withoutIgnoredSubtrees(
  nodes: SnapshotNode[],
  isIgnored: (node: SnapshotNode) => boolean,
): SnapshotNode[] {
  const matched = new Set<SnapshotNode>();
  const resolved = new Map<number, boolean>();
  for (const node of nodes) {
    if (!isIgnored(node)) continue;
    matched.add(node);
    resolved.set(node.index, true);
  }
  if (matched.size === 0) return nodes;
  const byIndex = new Map<number, SnapshotNode>(nodes.map((node) => [node.index, node]));
  return nodes.filter((node) => {
    if (matched.has(node)) return false;
    const ignored = isIndexInIgnoredSubtree(node.parentIndex, byIndex, resolved);
    if (!resolved.has(node.index)) resolved.set(node.index, ignored);
    return !ignored;
  });
}

function isIndexInIgnoredSubtree(
  startIndex: number | undefined,
  byIndex: ReadonlyMap<number, SnapshotNode>,
  resolved: Map<number, boolean>,
): boolean {
  if (startIndex === undefined) return false;
  const cachedStart = resolved.get(startIndex);
  if (cachedStart !== undefined) return cachedStart;
  const chain: number[] = [];
  const visiting = new Set<number>();
  let currentIndex: number | undefined = startIndex;
  let ignored = false;
  while (currentIndex !== undefined) {
    const cached = resolved.get(currentIndex);
    if (cached !== undefined) {
      ignored = cached;
      break;
    }
    if (visiting.has(currentIndex)) break;
    visiting.add(currentIndex);
    chain.push(currentIndex);
    currentIndex = byIndex.get(currentIndex)?.parentIndex;
  }
  for (const index of chain) {
    resolved.set(index, ignored);
  }
  return ignored;
}

function stableVisibleXCTestNodes(nodes: SnapshotNode[]): SnapshotNode[] {
  const visibility = createSnapshotVisibility(nodes);
  return nodes.filter((node) => isViewportRootNode(node) || visibility.isVisibleOnScreen(node));
}

export function stableCaptureSignalsEqual(
  left: StableCaptureSignal | undefined,
  right: StableCaptureSignal,
): boolean {
  if (
    !left ||
    left.captureBackend !== right.captureBackend ||
    left.nodes.length !== right.nodes.length
  )
    return false;
  return left.nodes.every((node, index) => {
    const candidate = right.nodes[index];
    if (!candidate || node.identity !== candidate.identity) return false;
    if (!node.rect || !candidate.rect) return node.rect === candidate.rect;
    return areCapturedRectsAtSamePosition(node.rect, candidate.rect);
  });
}

export function stableCaptureSignalsHaveBroadReplacement(
  left: StableCaptureSignal | undefined,
  right: StableCaptureSignal,
): boolean {
  // A backend transition must reset the ordinary quiet window, but it must not conceal a broad
  // semantic replacement. Both signals carry the same chrome-free visible projection the settle
  // diff collapses, and the transition baseline is only armed for XCTest sessions.
  if (!left || left.nodes.length === 0 || right.nodes.length === 0) return false;
  const remainingIdentities = new Map<string, number>();
  for (const node of left.nodes) {
    remainingIdentities.set(node.identity, (remainingIdentities.get(node.identity) ?? 0) + 1);
  }
  let sharedNodes = 0;
  for (const node of right.nodes) {
    const remaining = remainingIdentities.get(node.identity) ?? 0;
    if (remaining === 0) continue;
    sharedNodes += 1;
    remainingIdentities.set(node.identity, remaining - 1);
  }
  return sharedNodes / Math.max(left.nodes.length, right.nodes.length) < 0.5;
}

/**
 * Geometry enters the signal quantized to the pixel, which is what the shared capture band
 * (`areCapturedRectsAtSamePosition`, 1 px) has always effectively been compared against here: the
 * quiet window restarts on more than one WHOLE pixel of drift. Quantizing at the one place a signal
 * mints a rect keeps that band while leaving the comparison itself in `@agent-device/kernel`.
 */
function stableCaptureNodeSignal(node: SnapshotNode): SignalNode {
  return {
    identity: `${node.type ?? ''}#${stableSemanticIdentity(node)}`,
    ...(node.rect
      ? {
          rect: {
            x: Math.round(node.rect.x),
            y: Math.round(node.rect.y),
            width: Math.round(node.rect.width),
            height: Math.round(node.rect.height),
          },
        }
      : {}),
  };
}
function stableSemanticIdentity(node: SnapshotNode): string {
  return [node.label, node.identifier, node.value]
    .map((value) => String(value ?? '').trim())
    .join('#');
}
function sortKey(node: SignalNode): string {
  const rect = node.rect;
  return `${node.identity}#${rect ? `${rect.x},${rect.y},${rect.width},${rect.height}` : ''}`;
}
