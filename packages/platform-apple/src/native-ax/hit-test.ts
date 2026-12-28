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

export type NativeAxHit = Readonly<{ pid: number; node: RawSnapshotNode }>;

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
  return { pid: hit.pid, node };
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
