import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import { readSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { Point, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { isSameElement } from '../native-ax/hit-test.ts';
import type { WebField } from './contact.ts';
import { inside, refuse } from './owner.ts';

export function editorPoint(node: RawSnapshotNode, tree: readonly RawSnapshotNode[]) {
  if (node.type !== 'TextView' || !node.rect) return;
  const glyph = tree.find(
    (n) =>
      n.parentIndex === node.index &&
      n.pid === node.pid &&
      n.role === node.role &&
      n.type === 'StaticText' &&
      n.rect &&
      n.rect.width > 0 &&
      n.rect.height > 0,
  )?.rect;
  if (!glyph) return;
  // A blank editor center can miss WebKit. Aim inside the first rendered line.
  const x = glyph.x + glyph.width / 2;
  const y = glyph.y + Math.min(10, glyph.height / 2);
  if (inside(node.rect, x, y)) return { x, y };
}

export function webField(
  node: RawSnapshotNode,
  ownerPid: number,
  tree: readonly RawSnapshotNode[],
  viewport: SnapshotResult['viewport'],
): WebField {
  const { pid, label, rect } = node;
  if (
    !viewport ||
    !pid ||
    pid === ownerPid ||
    node.role !== 'WebAccessibilityObjectWrapper' ||
    !isTextFieldType(node.type) ||
    !label?.trim() ||
    !rect ||
    node.hittable !== true ||
    node.enabled === false ||
    node.visibleToUser === false
  )
    refuse('no visible web field');
  return {
    webPid: pid,
    label,
    ...fieldTraits(node.type),
    point: {
      width: viewport.width,
      height: viewport.height,
      ...(editorPoint(node, tree) ?? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }),
    },
  };
}

export function appField(identifier: string, type: string | undefined) {
  return { identifier, ...fieldTraits(type) };
}

function fieldTraits(type: string | undefined) {
  return {
    secure: type === 'SecureTextField',
    ...(type === 'TextView' ? { multiline: true as const } : {}),
  };
}

export function verifyFocusedView(
  snapshot: SnapshotResult,
  pid: number,
  identifier: string,
  view: RawSnapshotNode,
  point: Point,
  field: ElementTextTarget,
) {
  // UIKit can return no hit inside a focused text view after Return.
  // No tap is needed. The sender checks the first responder before every edit.
  const focus = focusedField(snapshot, pid);
  if (
    !focus ||
    !('identifier' in focus) ||
    focus.identifier !== identifier ||
    !focus.multiline ||
    view.pid !== pid ||
    view.role !== 'UITextView' ||
    view.visibleToUser === false ||
    !view.rect ||
    !inside(view.rect, point.x, point.y) ||
    !isSameElement(view, field)
  )
    refuse('focused text view changed');
}

export function isTextFieldType(
  type: string | undefined,
): type is 'TextField' | 'SecureTextField' | 'TextView' {
  return type === 'TextField' || type === 'SecureTextField' || type === 'TextView';
}

export function focusedField(snapshot: SnapshotResult, pid: number) {
  const nodes = readSnapshotCompleteTree(snapshot) ?? snapshot.nodes;
  if (!nodes) return;
  let field: RawSnapshotNode | undefined;
  for (const node of nodes) {
    if (!node.focused || !isTextFieldType(node.type)) continue;
    if (field) return;
    field = node;
  }
  if (field?.role === 'WebAccessibilityObjectWrapper')
    return webField(field, pid, nodes, snapshot.viewport);
  const identifier = field?.identifier;
  if (!field || (field.pid ?? pid) !== pid || !identifier?.trim() || field.enabled === false)
    return;
  if (nodes.some((node) => node !== field && node.identifier === identifier)) return;
  return appField(identifier, field.type);
}

export function typingFocus(snapshot: SnapshotResult, pid: number) {
  const nodes = readSnapshotCompleteTree(snapshot) ?? snapshot.nodes;
  if (
    !nodes?.some(
      (n) => n.focused && (n.role === 'WebAccessibilityObjectWrapper' || n.type === 'TextView'),
    )
  )
    return;
  const field = focusedField(snapshot, pid);
  if (!field || field.secure || (!('webPid' in field) && !field.multiline))
    refuse('typing requires one focused, non-secure editor');
  return field;
}
