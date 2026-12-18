import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  areCapturedRectsAtSamePosition,
  isCapturedRectWithin,
} from '@agent-device/kernel/rect-center';
import { isViewportRootNode, normalizeType } from '@agent-device/contracts/snapshot';
import type { TouchReceiverTarget, TouchReceiverVerdict } from '@agent-device/contracts/backend';
import type {
  QuerySelectorRuntimeOperations,
  TouchReceiverElement,
  TouchReceiverReading,
} from '@agent-device/contracts/selector-observation-runtime';
import type { SnapshotRuntimeExecution } from '@agent-device/contracts/snapshot-runtime';
import { isSemanticTouchTarget } from '@agent-device/selectors/touch-semantics';
import type { SessionState } from '../core/session-state.ts';

type TargetNode = TouchReceiverTarget['node'];
type TargetAncestor = NonNullable<TouchReceiverTarget['ancestors']>[number];

/**
 * The touch reaches the target when an element of the chain is the target and no element below it
 * carries another identifier, or when the single-element chain hits an unnamed non-root `Other`
 * container ancestor strictly larger than the named target (e.g. an out-of-process PHPicker host
 * view). An unnamed target that only nests with an unnamed element cannot be told apart from it,
 * so that read is unknown.
 */
export function classifyTouchReceiverReading(
  reading: TouchReceiverReading | undefined,
  node: TargetNode,
  parent?: TouchReceiverTarget['parent'],
  ancestors: readonly TargetAncestor[] = [],
): TouchReceiverVerdict {
  if (reading?.kind === 'windowed') return { kind: 'inapplicable' };
  const chain = reading?.kind === 'measured' ? reading.chain : [];
  const hit = chain[0];
  if (!hit) return { kind: 'unknown' };
  if (
    node.type === 'Button' &&
    !hasName(node) &&
    parent?.type === 'PopUpButton' &&
    areCapturedRectsAtSamePosition(parent.rect, node.rect)
  ) {
    // The runner walks from the hit to its immediate parent. Never search past a cover.
    const wrapper = hasName(hit) ? hit : chain[1];
    if (
      wrapper &&
      areCapturedRectsAtSamePosition(hit.rect, node.rect) &&
      matchesMenuWrapper(wrapper, parent, node)
    ) {
      return { kind: 'target' };
    }
    return { kind: 'other', receiver: hit };
  }
  const reachable = reachableElements(chain, node);
  if (reachable.some((element) => isTargetElement(element, node))) return { kind: 'target' };
  if (chain.length === 1 && isUnnamedAncestorHost(hit, node, ancestors)) return { kind: 'target' };
  if (!hasName(node) && reachable.some((element) => !hasName(element) && nests(element, node))) {
    return { kind: 'unknown' };
  }
  return { kind: 'other', receiver: hit };
}

function matchesMenuWrapper(
  wrapper: TouchReceiverElement,
  parent: NonNullable<TouchReceiverTarget['parent']>,
  node: TargetNode,
): boolean {
  const id = normalizedText(parent.identifier);
  const label = normalizedText(parent.label);
  return (
    id !== '' &&
    id === normalizedText(wrapper.identifier) &&
    label !== '' &&
    label === normalizedText(wrapper.label) &&
    areCapturedRectsAtSamePosition(wrapper.rect, node.rect)
  );
}

function isUnnamedAncestorHost(
  hit: TouchReceiverElement,
  node: TargetNode,
  ancestors: readonly TargetAncestor[],
): boolean {
  if (
    !hasName(node) ||
    hasName(hit) ||
    !isCapturedRectWithin(node.rect, hit.rect) ||
    areCapturedRectsAtSamePosition(hit.rect, node.rect)
  ) {
    return false;
  }
  return ancestors.some(
    (ancestor) =>
      !hasName(ancestor) &&
      normalizeType(ancestor.type ?? '') === 'other' &&
      !isViewportRootNode(ancestor) &&
      !isSemanticTouchTarget({ index: 0, ...ancestor }) &&
      isCapturedRectWithin(node.rect, ancestor.rect) &&
      !areCapturedRectsAtSamePosition(ancestor.rect, node.rect) &&
      areCapturedRectsAtSamePosition(hit.rect, ancestor.rect),
  );
}

// The touch reaches an element with another identifier before any ancestor, so neither it nor an
// element above it can confirm the target.
function reachableElements(
  chain: readonly TouchReceiverElement[],
  node: TargetNode,
): readonly TouchReceiverElement[] {
  const identifier = normalizedText(node.identifier);
  const other = chain.findIndex((element) => {
    const elementIdentifier = normalizedText(element.identifier);
    return elementIdentifier !== '' && elementIdentifier !== identifier;
  });
  return other < 0 ? chain : chain.slice(0, other);
}

// Frames only need to nest: a snapshot clips a partly scrolled-out target's rect, and the live
// frame is whole.
function isTargetElement(element: TouchReceiverElement, node: TargetNode): boolean {
  if (!hasName(node)) {
    return !hasName(element) && areCapturedRectsAtSamePosition(element.rect, node.rect);
  }
  if (!nests(element, node)) return false;
  if (normalizedText(element.identifier)) return true;
  const label = normalizedText(node.label);
  return label !== '' && normalizedText(element.label) === label;
}

function hasName(element: Pick<SnapshotNode, 'identifier' | 'label'>): boolean {
  return normalizedText(element.identifier) !== '' || normalizedText(element.label) !== '';
}

function nests(element: TouchReceiverElement, node: TargetNode): boolean {
  return (
    isCapturedRectWithin(node.rect, element.rect) || isCapturedRectWithin(element.rect, node.rect)
  );
}

function normalizedText(text: string | undefined): string {
  return text?.replaceAll(/\s+/g, ' ').trim() ?? '';
}

export async function probeIosTouchReceiver(params: {
  session: SessionState;
  target: TouchReceiverTarget;
  querySelector: QuerySelectorRuntimeOperations['querySelector'];
  execution: SnapshotRuntimeExecution;
  signal?: AbortSignal;
}): Promise<TouchReceiverVerdict> {
  const { session, target, querySelector, execution, signal } = params;
  try {
    const { touchReceiver } = await querySelector({
      probe: 'touchReceiver',
      point: target.point,
      targetRect: target.node.rect,
      ...(signal ? { signal } : {}),
      ...(session.appBundleId === undefined
        ? {}
        : { options: { appBundleId: session.appBundleId } }),
      execution,
    });
    return classifyTouchReceiverReading(
      touchReceiver,
      target.node,
      target.parent,
      target.ancestors,
    );
  } catch {
    return { kind: 'unknown' };
  }
}
