import { readSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import { areCapturedRectsAtSamePosition } from '@agent-device/kernel/rect-center';
import { refuse } from './owner.ts';

export function fieldTree(snapshot: SnapshotResult) {
  return readSnapshotCompleteTree(snapshot.nodes) ?? snapshot.nodes ?? [];
}

export function appField(node: RawSnapshotNode, snapshot: SnapshotResult, pid: number) {
  const { identifier, type } = node;
  if (
    !identifier?.trim() ||
    !node.rect ||
    !isPositiveFiniteRect(node.rect) ||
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

export function verifySameFocus(
  before: SnapshotResult,
  after: SnapshotResult,
  pid: number,
  field: AppField,
) {
  const focus = focusedField(after, pid);
  const original = fieldTree(before).find((node) => node.identifier === field.identifier);
  const current = fieldTree(after).find((node) => node.focused);
  if (
    !current?.rect ||
    focus.identifier !== field.identifier ||
    focus.secure !== field.secure ||
    focus.multiline !== field.multiline ||
    original?.role !== current?.role ||
    !areCapturedRectsAtSamePosition(original?.rect, current?.rect)
  )
    refuse('the focused field changed before dispatch');
  return current;
}
