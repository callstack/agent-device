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
 * The touch reaches the target when an element of the chain is the target and no element below it
 * carries another identifier. An unnamed target that only nests with an unnamed element cannot be
 * told apart from it, so that read is unknown. The parent run past an unnamed cover (#5533) is
 * heavier evidence than the walked chain: it confirms only an element whose nonempty identifier
 * equals the target's at the target's own position within the capture band, never a label alone.
 */
export function classifyTouchReceiverReading(
  reading: TouchReceiverReading | undefined,
  node: TargetNode,
  parent?: TouchReceiverTarget['parent'],
): TouchReceiverVerdict {
  if (reading?.kind === 'windowed') return { kind: 'inapplicable' };
  const chain = reading?.kind === 'measured' ? reading.chain : [];
  const pastCover = reading?.kind === 'measured' ? (reading.pastCover ?? []) : [];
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
  // The run is read as a suffix of the walked chain, so an element with another identifier between
  // the cover and the run cuts the run off the same way it cuts the chain.
  const reachable = reachableElements([...chain, ...pastCover], node);
  const walked = reachable.filter((_, index) => index < chain.length);
  if (walked.some((element) => isTargetElement(element, node))) return { kind: 'target' };
  const identifier = normalizedText(node.identifier);
  if (
    identifier !== '' &&
    reachable.some(
      (element, index) => index >= chain.length && isPastCoverTarget(element, identifier, node),
    )
  ) {
    return { kind: 'target' };
  }
  if (!hasName(node) && reachable.some((element) => !hasName(element) && nests(element, node))) {
    return { kind: 'unknown' };
  }
  return { kind: 'other', receiver: hit };
}

// The parent run past an unnamed cover confirms only the target's own identity: a matching
// nonempty identifier at the target's own position within the capture band. A label alone never
// confirms it — a common parent above an independent overlay can carry the target's label without
// being the target — and neither does a larger element carrying the target's identifier at another
// position, such as a duplicate-identifier host or a full-screen ancestor (#5533).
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
    return classifyTouchReceiverReading(touchReceiver, target.node, target.parent);
  } catch {
    return { kind: 'unknown' };
  }
}
