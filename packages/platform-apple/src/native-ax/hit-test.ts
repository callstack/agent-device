import type { RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import { snapshotSourceError } from '../snapshot-source/errors.ts';
import {
  assertSnapshotBridgeEnvelope,
  bridgeFailureFromEnvelope,
  isRecord,
  type SnapshotBridgeEnvelope,
} from '../snapshot-source/protocol.ts';
import { decodeSnapshotBridgeTree, isWebPressTarget } from '../snapshot-source/tree.ts';
import type { SnapshotSourceLimits } from '../snapshot-source/types.ts';

type LandscapeHit = Readonly<{
  rotation: 'rot90' | 'rot270';
  width: number;
  height: number;
  x: number;
  y: number;
}>;
export type NativeAxHit = Readonly<{
  pid: number;
  node: RawSnapshotNode;
  landscape?: LandscapeHit;
}>;

function readLandscapeHit(value: unknown): LandscapeHit {
  if (isRecord(value)) {
    const { rotation, width, height, x, y } = value;
    if (
      (rotation === 'rot90' || rotation === 'rot270') &&
      typeof width === 'number' &&
      typeof height === 'number' &&
      typeof x === 'number' &&
      typeof y === 'number' &&
      Number.isFinite(width) &&
      width > height &&
      x >= 0 &&
      x < height &&
      y >= 0 &&
      y < width
    )
      return { rotation, width, height, x, y };
  }
  throw snapshotSourceError('malformed-tree', 'hit-invalid');
}

export function createNativeAxHitTestRequest(
  input: Readonly<{
    requestId: string;
    pid: number;
    generation: string;
    point: Readonly<{ x: number; y: number }>;
    maxDurationMs: number;
  }>,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    verb: 'hitTest',
    requestId: input.requestId,
    pid: input.pid,
    generation: input.generation,
    x: input.point.x,
    y: input.point.y,
    maxDurationMs: input.maxDurationMs,
  });
}

/** The element at the point, or null when accessibility has none there. A refusal throws its typed failure. */
export function acceptNativeAxHit(
  envelope: SnapshotBridgeEnvelope,
  expected: Readonly<{ requestId: string; pid: number; generation: string }>,
  limits: SnapshotSourceLimits,
): NativeAxHit | null {
  assertSnapshotBridgeEnvelope(envelope, expected.requestId);
  if (envelope.ok !== true) bridgeFailureFromEnvelope(envelope);
  if (envelope.pid !== expected.pid || envelope.generation !== expected.generation) {
    throw snapshotSourceError('stale-target', 'hit-test-target-mismatch');
  }
  const { hit } = envelope;
  if (hit === null) return null;
  if (
    !isRecord(hit) ||
    typeof hit.pid !== 'number' ||
    !Number.isSafeInteger(hit.pid) ||
    hit.pid <= 0
  ) {
    throw snapshotSourceError('malformed-tree', 'hit-invalid');
  }
  const [node] = decodeSnapshotBridgeTree(hit.node, { truncated: false }, limits).nodes;
  if (!node) throw snapshotSourceError('malformed-tree', 'hit-invalid');
  return hit.landscape === undefined
    ? { pid: hit.pid, node }
    : { pid: hit.pid, node, landscape: readLandscapeHit(hit.landscape) };
}

/** A value can change between the two reads, so it is not part of the identity. */
export function isSameElement(
  left: RawSnapshotNode,
  right: Pick<RawSnapshotNode, 'type' | 'role' | 'label' | 'identifier' | 'rect'>,
): boolean {
  return (
    left.type === right.type &&
    left.role === right.role &&
    left.identifier === right.identifier &&
    left.label === right.label &&
    isSameRect(left.rect, right.rect)
  );
}

function isSameRect(left: Rect | undefined, right: Rect | undefined): boolean {
  if (!left || !right) return left === right;
  return (['x', 'y', 'width', 'height'] as const).every(
    (side) => Math.abs(left[side] - right[side]) <= 0.5,
  );
}

function visibleReceiver(n: RawSnapshotNode) {
  return n.hittable === true && n.enabled !== false && n.visibleToUser !== false;
}
function cellProxy(node: RawSnapshotNode) {
  // UIKit can expose the same cell through a proxy in the tree and a concrete cell at the point.
  return node.role === 'UITableViewCell' && node.identifier?.trim() && node.label?.trim()
    ? { ...node, role: 'UITableViewCellAccessibilityElement', type: 'Cell' }
    : undefined;
}
export function matchingReceiver(
  tree: readonly RawSnapshotNode[],
  hit: NativeAxHit,
  ownerPid: number,
) {
  const web = hit.pid !== ownerPid;
  const { node } = hit;
  if (web && !isWebPressTarget(node)) return;
  const proxy = cellProxy(node);
  const matches = tree.filter((n) => isSameElement(n, node) || (proxy && isSameElement(n, proxy)));
  const [first, second] = matches;
  if (!first || (first.pid ?? ownerPid) !== hit.pid) return;
  if (web && !visibleReceiver(first)) return;
  if (!second) return first;
  // WebKit can repeat a plain link on its sole child. Never collapse siblings or mixed links.
  if (
    !web ||
    node.type !== 'Link' ||
    matches.length !== 2 ||
    second.parentIndex !== first.index ||
    second.pid !== hit.pid ||
    !visibleReceiver(second)
  )
    return;
  if (
    tree.some(
      (n) => n.parentIndex === second.index || (n.parentIndex === first.index && n !== second),
    )
  )
    return;
  return first;
}

function matchesSpringBoardItem(target: RawSnapshotNode, card: boolean) {
  if (!target.identifier) return false;
  if (card) {
    if (
      target.type !== 'Other' ||
      !target.label?.trim() ||
      !/^card:[^:]+:sceneID:.+$/u.test(target.identifier)
    )
      return false;
  } else if (
    target.type !== 'Icon' ||
    target.role !== 'SBIconView' ||
    target.label !== target.identifier
  )
    return false;
  return true;
}
// Only follow earlier parents in the original SpringBoard process.
function springBoardParent(tree: readonly RawSnapshotNode[], child: RawSnapshotNode, pid: number) {
  const index = child.parentIndex;
  if (index === undefined || index >= child.index) return;
  const parent = tree[index];
  return parent?.index === index && parent.pid === pid ? parent : undefined;
}
function isItemContainer(parent: RawSnapshotNode, card: boolean) {
  return card
    ? parent.role === 'SBFluidSwitcherContentView' && parent.identifier === 'AppSwitcherContentView'
    : parent.role === 'SBIconListModel' || parent.role === 'SBDockIconListView';
}

export function isSpringBoardTarget(
  tree: readonly RawSnapshotNode[],
  target: RawSnapshotNode,
  pid: number,
): boolean {
  if (target.pid !== pid || target.hittable !== true || !target.identifier) return false;
  const card = target.role === 'SBAppSwitcherAppAccessibilityElement';
  if (!matchesSpringBoardItem(target, card)) return false;
  let parent = springBoardParent(tree, target, pid);
  if (!parent || !isItemContainer(parent, card)) return false;
  let rootFolder = false;
  while (parent) {
    if (card && parent.role === 'SBMainSwitcherWindow')
      return parent.identifier === 'SBSwitcherWindow:Main';
    if (!card && parent.role === 'SBHomeScreenWindow') return rootFolder;
    if (parent.role === 'SBRootFolderView') rootFolder = true;
    parent = springBoardParent(tree, parent, pid);
  }
  return false;
}
