import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  areCapturedRectsAtSamePosition,
  isCapturedRectWithin,
} from '@agent-device/kernel/rect-center';
import type { TouchReceiverTarget, TouchReceiverVerdict } from '@agent-device/contracts/backend';
import type {
  QuerySelectorRuntimeOperations,
  TouchReceiverElement,
  TouchReceiverReading,
} from '@agent-device/contracts/selector-observation-runtime';
import type { SnapshotRuntimeExecution } from '@agent-device/contracts/snapshot-runtime';
import type { SessionState } from '../core/session-state.ts';

type TargetNode = TouchReceiverTarget['node'];

/**
 * The touch reaches the target when an element of the walked chain is the target and no element
 * below it carries another identifier. The parent run past an unnamed cover (#5533) confirms only
 * a matching nonempty identifier at the target's own position within the capture band. The first
 * accessibility element of the whole walk owns the touch, so it confirms the target by label too
 * (#5758). An unnamed target that only nests with an unnamed element is unknown.
 */
export function classifyTouchReceiverReading(
  reading: TouchReceiverReading | undefined,
  node: TargetNode,
  parent?: TouchReceiverTarget['parent'],
): TouchReceiverVerdict {
  if (reading?.kind === 'windowed') return { kind: 'inapplicable' };
  if (reading?.kind !== 'measured') return { kind: 'unknown' };
  const { chain, pastCover } = reading;
  const hit = chain[0];
  if (!hit) return { kind: 'unknown' };
  const menuWrapper = menuWrapperVerdict(hit, chain, node, parent);
  if (menuWrapper) return menuWrapper;
  const { reachable, coverAt } = reachableReading(chain, pastCover ?? [], node);
  if (reachable.slice(0, coverAt).some((element) => isTargetElement(element, node))) {
    return { kind: 'target' };
  }
  if (pastCoverConfirms(reachable.slice(coverAt), node)) return { kind: 'target' };
  if (touchOwnerConfirms(reachable, node, parent)) return { kind: 'target' };
  if (unnamedNesting(reachable, node)) return { kind: 'unknown' };
  return { kind: 'other', receiver: hit };
}

// The PopUpButton menu case: the runner walks from the hit to its immediate parent, so the named
// wrapper is the hit itself or the element beside it. Never search past a cover here.
function menuWrapperVerdict(
  hit: TouchReceiverElement,
  chain: readonly TouchReceiverElement[],
  node: TargetNode,
  parent: TouchReceiverTarget['parent'],
): TouchReceiverVerdict | undefined {
  if (
    node.type !== 'Button' ||
    hasName(node) ||
    parent?.type !== 'PopUpButton' ||
    !areCapturedRectsAtSamePosition(parent.rect, node.rect)
  ) {
    return undefined;
  }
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

// The walked chain and the parent run, cut at the first element with another identifier: such an
// element between the cover and the run cuts the run off the same way it cuts the chain.
// `coverAt` is where the run begins inside the cut reading.
function reachableReading(
  chain: readonly TouchReceiverElement[],
  pastCover: readonly TouchReceiverElement[],
  node: TargetNode,
): { reachable: readonly TouchReceiverElement[]; coverAt: number } {
  const elements = [...chain, ...pastCover];
  const identifier = normalizedText(node.identifier);
  const other = elements.findIndex((element) => {
    const elementIdentifier = normalizedText(element.identifier);
    return elementIdentifier !== '' && elementIdentifier !== identifier;
  });
  const reachable = other < 0 ? elements : elements.slice(0, other);
  return { reachable, coverAt: Math.min(reachable.length, chain.length) };
}

// The run past an unnamed cover confirms only the target's own identity: a matching nonempty
// identifier at the target's own position within the capture band. A label alone, or the same
// identifier at another position, never confirms (#5533).
function pastCoverConfirms(run: readonly TouchReceiverElement[], node: TargetNode): boolean {
  const identifier = normalizedText(node.identifier);
  return identifier !== '' && run.some((element) => isPastCoverTarget(element, identifier, node));
}

// An accessibility element hides its descendants from the snapshot. So the first one on the walk is
// what the snapshot lists for the touch: the target itself, or the text that draws a link target.
// A container that only shares the target's label is no accessibility element, so an overlay inside
// it stays a cover (#5758).
function touchOwnerConfirms(
  reachable: readonly TouchReceiverElement[],
  node: TargetNode,
  parent: TouchReceiverTarget['parent'],
): boolean {
  const owner = reachable.find((element) => element.isElement);
  if (!owner) return false;
  if (isSameNamedElement(owner, node)) return true;
  return (
    owner === reachable[0] &&
    node.type === 'Link' &&
    parent?.type === 'StaticText' &&
    isSameNamedElement(owner, parent) &&
    isCapturedRectWithin(node.rect, owner.rect)
  );
}

function isSameNamedElement(
  element: TouchReceiverElement,
  node: NonNullable<TouchReceiverTarget['parent']>,
): boolean {
  return (
    hasName(node) &&
    normalizedText(element.identifier) === normalizedText(node.identifier) &&
    normalizedText(element.label) === normalizedText(node.label) &&
    areCapturedRectsAtSamePosition(element.rect, node.rect)
  );
}

// An unnamed target that only nests with an unnamed element cannot be told apart from it.
function unnamedNesting(reachable: readonly TouchReceiverElement[], node: TargetNode): boolean {
  return !hasName(node) && reachable.some((element) => !hasName(element) && nests(element, node));
}

function isPastCoverTarget(
  element: TouchReceiverElement,
  identifier: string,
  node: TargetNode,
): boolean {
  return (
    normalizedText(element.identifier) === identifier &&
    areCapturedRectsAtSamePosition(element.rect, node.rect)
  );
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
    return classifyTouchReceiverReading(touchReceiver, target.node, target.parent);
  } catch {
    return { kind: 'unknown' };
  }
}
