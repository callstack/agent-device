import type { RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import { snapshotSourceError } from '../snapshot-source/errors.ts';
import {
  assertSnapshotBridgeEnvelope,
  bridgeFailureFromEnvelope,
  isRecord,
  type SnapshotBridgeEnvelope,
} from '../snapshot-source/protocol.ts';
import { decodeSnapshotBridgeTree } from '../snapshot-source/tree.ts';
import type { SnapshotSourceLimits } from '../snapshot-source/types.ts';

/**
 * The leaf that stands for a web page or an extension. Its process draws inside the app, and the
 * snapshot does not name that process, so a hit there can be the target's own content.
 */
const REMOTE_ELEMENT_CLASS = 'AXRemoteElement';

export type NativeAxHit = Readonly<{ pid: number; node: RawSnapshotNode }>;

/**
 * What a native hit test says about a press on one snapshot node.
 *
 * `reachable` means that accessibility puts the target at the point. It does not prove delivery: a
 * view that is not an accessibility element can take the touch, and the hit test looks through it.
 * `blocked` names an element that accessibility puts there instead. `unproven` claims neither.
 */
export type PressAdmission =
  | Readonly<{ kind: 'reachable'; via: 'target' | 'descendant' }>
  | Readonly<{ kind: 'blocked'; by: 'other-element' | 'other-process'; hit: NativeAxHit }>
  | Readonly<{
      kind: 'unproven';
      reason:
        | 'no-element'
        | 'container'
        | 'remote-content'
        | 'hit-not-in-snapshot'
        | 'hit-ambiguous';
    }>;

export function createNativeAxHitTestRequest(
  input: Readonly<{
    requestId: string;
    pid: number;
    generation: string;
    point: Readonly<{ x: number; y: number }>;
    maxDurationMs: number;
    expectedProcessStartTime?: string;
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
    ...(input.expectedProcessStartTime !== undefined
      ? { expectedProcessStartTime: input.expectedProcessStartTime }
      : {}),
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
  if (!isRecord(hit) || !Number.isSafeInteger(hit.pid) || (hit.pid as number) <= 0) {
    throw snapshotSourceError('malformed-tree', 'hit-invalid');
  }
  const [node] = decodeSnapshotBridgeTree(hit.node, { truncated: false }, limits).nodes;
  if (!node) throw snapshotSourceError('malformed-tree', 'hit-invalid');
  return { pid: hit.pid as number, node };
}

/** Relates a hit to the snapshot the target came from. `target` is an index into `nodes`. */
export function admitPress(
  nodes: readonly RawSnapshotNode[],
  target: number,
  targetPid: number,
  hit: NativeAxHit | null,
): PressAdmission {
  if (!hit) return { kind: 'unproven', reason: 'no-element' };
  if (hit.pid !== targetPid) {
    return nodes.some((node) => node.role === REMOTE_ELEMENT_CLASS)
      ? { kind: 'unproven', reason: 'remote-content' }
      : { kind: 'blocked', by: 'other-process', hit };
  }
  const matches = nodes.flatMap((node, index) => (isSameElement(node, hit.node) ? [index] : []));
  if (matches.length > 1) return { kind: 'unproven', reason: 'hit-ambiguous' };
  const [found] = matches;
  if (found === undefined) return { kind: 'unproven', reason: 'hit-not-in-snapshot' };
  if (found === target) return { kind: 'reachable', via: 'target' };
  if (isAncestor(nodes, target, found)) return { kind: 'reachable', via: 'descendant' };
  if (isAncestor(nodes, found, target)) return { kind: 'unproven', reason: 'container' };
  return { kind: 'blocked', by: 'other-element', hit };
}

/** A value can change between the two reads, so it is not part of the identity. */
export function isSameElement(left: RawSnapshotNode, right: RawSnapshotNode): boolean {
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

function isAncestor(nodes: readonly RawSnapshotNode[], ancestor: number, index: number): boolean {
  let parent = nodes[index]?.parentIndex;
  while (parent !== undefined) {
    if (parent === ancestor) return true;
    parent = nodes[parent]?.parentIndex;
  }
  return false;
}
