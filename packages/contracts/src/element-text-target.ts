import type { SnapshotNode } from '@agent-device/kernel/snapshot';

/** Identity carried from a resolved node into a live text read or fill at its point. */
export type ElementTextTarget = Pick<
  SnapshotNode,
  'identifier' | 'bundleId' | 'type' | 'role' | 'pid' | 'label' | 'rect'
>;
