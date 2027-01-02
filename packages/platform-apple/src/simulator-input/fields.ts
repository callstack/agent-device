import { readSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { refuse } from './owner.ts';

export function fieldTree(snapshot: SnapshotResult) {
  return readSnapshotCompleteTree(snapshot.nodes) ?? snapshot.nodes ?? [];
}

export function appField(node: RawSnapshotNode, snapshot: SnapshotResult, pid: number) {
  const { identifier, type } = node;
  if (
    !identifier?.trim() ||
    node.pid !== pid ||
    node.enabled === false ||
    node.visibleToUser === false ||
    node.role === 'WebAccessibilityObjectWrapper' ||
    (type !== 'TextField' && type !== 'SecureTextField' && type !== 'TextView') ||
    fieldTree(snapshot).filter((n) => n.identifier === identifier).length !== 1
  )
    refuse('input requires one identified app field');
  return {
    identifier,
    secure: type === 'SecureTextField',
    ...(type === 'TextView' ? { multiline: true as const } : {}),
  };
}

export type AppField = ReturnType<typeof appField>;

export function focusedField(snapshot: SnapshotResult, pid: number) {
  const [field, other] = fieldTree(snapshot).filter((node) => node.focused);
  if (!field || other) refuse('input requires a unique focused field');
  return appField(field, snapshot, pid);
}
