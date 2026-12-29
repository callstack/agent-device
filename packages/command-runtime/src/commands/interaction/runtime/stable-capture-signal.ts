import {
  snapshotNodeKind,
  type Rect,
  type SnapshotCaptureBackend,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import type { SettleChangingNode } from '@agent-device/contracts/interaction';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { createSnapshotVisibility, isViewportRootNode } from '@agent-device/contracts/snapshot';
import { displayLabel } from '@agent-device/capture-kit/snapshot-lines';
import { areCapturedRectsAtSamePosition } from '@agent-device/kernel/rect-center';

export const MAX_SETTLE_CHANGING_NODES = 5;

export type StableCaptureSignal = {
  captureBackend?: SnapshotCaptureBackend;
  nodes: SignalNode[];
};
type SignalNode = {
  identity: string;
  rect?: Rect;
  type: string;
  identifier: string;
  ref?: string;
  label?: string;
  order: number;
};

export function stableCaptureSignal(
  snapshot: Pick<SnapshotState, 'backend' | 'nodes' | 'snapshotQuality'>,
): StableCaptureSignal {
  const captureBackend = snapshot.snapshotQuality?.backend;
  // XCTest backends can retain offscreen descendants. Settle compares their visible semantic
  // projection so internal scroll churn does not restart the quiet window.
  const source =
    snapshot.backend === 'xctest' ? stableVisibleXCTestNodes(snapshot.nodes) : snapshot.nodes;
  const nodes = source.map((node, order) => stableCaptureNodeSignal(node, order));
  nodes.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return { captureBackend, nodes };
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
    return signalNodeRectsEqual(node.rect, candidate.rect);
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

export type StableChangingNodeTracker = {
  recordTransition: (previous: StableCaptureSignal, current: StableCaptureSignal) => void;
  reset: () => void;
  topNodes: (limit?: number) => SettleChangingNode[];
};

type TrackedChangingNode = {
  count: number;
  lastStep: number;
  node: SignalNode;
};

/**
 * Tracks nodes that differed across consecutive captures in a settle loop. When the loop ends
 * without settling, returns the nodes that kept changing (or caused the latest instability), ranked
 * by change frequency, recency, and snapshot tree order, without altering when a screen settles.
 */
export function createChangingNodeTracker(): StableChangingNodeTracker {
  const tracked = new Map<string, TrackedChangingNode>();
  let transitionCount = 0;
  return {
    recordTransition(previous, current) {
      const changed = stableCaptureChangedNodes(previous, current);
      if (changed.length === 0) return;
      transitionCount += 1;
      const seenThisStep = new Set<string>();
      for (const node of changed) {
        if (!node.ref && !node.label) continue;
        const key = changingNodeTrackingKey(node);
        if (seenThisStep.has(key)) continue;
        seenThisStep.add(key);
        const existing = tracked.get(key);
        if (existing) {
          existing.count += 1;
          existing.lastStep = transitionCount;
          existing.node = node;
        } else {
          tracked.set(key, { count: 1, lastStep: transitionCount, node });
        }
      }
    },
    reset() {
      tracked.clear();
      transitionCount = 0;
    },
    topNodes(limit = MAX_SETTLE_CHANGING_NODES) {
      if (transitionCount === 0 || tracked.size === 0 || limit <= 0) return [];
      const kept = [...tracked.values()].filter(
        (entry) => entry.count >= 2 || entry.lastStep === transitionCount,
      );
      kept.sort(
        (a, b) => b.count - a.count || b.lastStep - a.lastStep || a.node.order - b.node.order,
      );
      return kept.slice(0, limit).map(({ node }) => ({
        ...(node.ref ? { ref: node.ref } : {}),
        ...(node.label ? { label: node.label } : {}),
      }));
    },
  };
}

function stableCaptureChangedNodes(
  left: StableCaptureSignal,
  right: StableCaptureSignal,
): SignalNode[] {
  const leftBuckets = new Map<string, SignalNode[]>();
  for (const node of left.nodes) {
    const bucket = leftBuckets.get(node.identity);
    if (bucket) bucket.push(node);
    else leftBuckets.set(node.identity, [node]);
  }
  const unmatchedRight: SignalNode[] = [];
  for (const candidate of right.nodes) {
    const bucket = leftBuckets.get(candidate.identity);
    const matchIndex = bucket
      ? bucket.findIndex((prev) => signalNodeRectsEqual(prev.rect, candidate.rect))
      : -1;
    if (matchIndex !== -1) {
      bucket!.splice(matchIndex, 1);
    } else {
      unmatchedRight.push(candidate);
    }
  }
  if (unmatchedRight.length > 0) return unmatchedRight;
  const unmatchedLeft: SignalNode[] = [];
  for (const bucket of leftBuckets.values()) {
    unmatchedLeft.push(...bucket);
  }
  return unmatchedLeft;
}

function signalNodeRectsEqual(left: Rect | undefined, right: Rect | undefined): boolean {
  if (!left || !right) return left === right;
  return areCapturedRectsAtSamePosition(left, right);
}

function changingNodeTrackingKey(node: SignalNode): string {
  if (node.ref) return `ref:${node.ref}`;
  const rect = node.rect
    ? `${node.rect.x},${node.rect.y},${node.rect.width},${node.rect.height}`
    : '';
  return `pos:${node.type}#${node.identifier}#${rect}#${node.order}`;
}

/**
 * Geometry enters the signal quantized to the pixel, which is what the shared capture band
 * (`areCapturedRectsAtSamePosition`, 1 px) has always effectively been compared against here: the
 * quiet window restarts on more than one WHOLE pixel of drift. Quantizing at the one place a signal
 * mints a rect keeps that band while leaving the comparison itself in `@agent-device/kernel`.
 */
function stableCaptureNodeSignal(node: SnapshotNode, order: number): SignalNode {
  const label = displayLabel(node, snapshotNodeKind(node));
  return {
    identity: `${node.type ?? ''}#${stableSemanticIdentity(node)}`,
    type: node.type ?? '',
    identifier: String(node.identifier ?? '').trim(),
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
    ...(node.ref ? { ref: node.ref } : {}),
    ...(label ? { label } : {}),
    order,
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
