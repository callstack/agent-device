import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { snapshotSourceError } from './errors.ts';
import {
  assertSnapshotBridgeEnvelope,
  bridgeFailureFromEnvelope,
  isRecord,
  type SnapshotBridgeEnvelope,
} from './protocol.ts';
import { decodeSnapshotBridgeTree } from './tree.ts';
import type { SnapshotSourceLimits } from './types.ts';

export type HitRequest = Readonly<{
  simulator: import('./types.ts').SnapshotSourceTarget['simulator'];
  pid: number;
  generation: string;
  point: Readonly<{ x: number; y: number }>;
  signal?: AbortSignal;
}>;
type LandscapeHit = Readonly<{
  rotation: 'rot90' | 'rot270';
  width: number;
  height: number;
  x: number;
  y: number;
}>;
export type NativeAxHit = Readonly<{
  node: RawSnapshotNode;
  touchMatch: 'element' | 'inner-switch' | undefined;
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

/** The element at the point, or null when accessibility has none there. A refusal throws its typed failure. */
export function acceptNativeAxHit(
  envelope: SnapshotBridgeEnvelope,
  expected: Readonly<{
    requestId: string;
    pid: number;
    generation: string;
    processStartTime: string;
  }>,
  limits: SnapshotSourceLimits,
): NativeAxHit | null {
  assertSnapshotBridgeEnvelope(envelope, expected.requestId);
  if (envelope.ok !== true) bridgeFailureFromEnvelope(envelope);
  if (
    envelope.pid !== expected.pid ||
    envelope.generation !== expected.generation ||
    envelope.processStartTime !== expected.processStartTime
  ) {
    throw snapshotSourceError('stale-target', 'hit-test-target-mismatch');
  }
  const { hit } = envelope;
  if (hit === null) return null;
  if (!isRecord(hit) || !isRecord(hit.node)) {
    throw snapshotSourceError('malformed-tree', 'hit-invalid');
  }
  const [node, extra] = decodeSnapshotBridgeTree(hit.node, { truncated: false }, limits).nodes;
  if (!node?.role || !node.rect || extra)
    throw snapshotSourceError('malformed-tree', 'hit-invalid');
  return {
    node,
    touchMatch:
      hit.touchMatch === 'element' || hit.touchMatch === 'inner-switch'
        ? hit.touchMatch
        : undefined,
    ...(hit.landscape === undefined ? {} : { landscape: readLandscapeHit(hit.landscape) }),
  };
}
