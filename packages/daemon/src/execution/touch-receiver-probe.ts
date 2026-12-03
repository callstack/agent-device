import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  areCapturedRectsAtSamePosition,
  isCapturedRectWithin,
} from '@agent-device/kernel/rect-center';
import type {
  TouchReceiverElement,
  TouchReceiverTarget,
  TouchReceiverVerdict,
} from '@agent-device/contracts/backend';
import type {
  QuerySelectorRuntimeOperations,
  TouchReceiverChainElement,
  TouchReceiverReading,
} from '@agent-device/contracts/selector-observation-runtime';
import type { SnapshotRuntimeExecution } from '@agent-device/contracts/snapshot-runtime';
import type { SessionState } from '../core/session-state.ts';

/**
 * Maps one live hit test to a verdict about the resolved target. The touch reaches the target when
 * an element of the chain is the target and no element below it carries another identifier, so a
 * hit on the target's own unnamed child also reaches it. An unnamed target that only nests with an
 * unnamed element cannot be told apart from it, so that read is unknown. Any other measured chain
 * names the element hit at the point as the receiver.
 */
export function classifyTouchReceiverReading(
  reading: TouchReceiverReading | undefined,
  node: Pick<SnapshotNode, 'identifier' | 'label' | 'rect'>,
): TouchReceiverVerdict {
  if (reading?.kind === 'windowed') return { kind: 'inapplicable' };
  const hit = reading?.kind === 'measured' ? reading.chain[0] : undefined;
  if (!reading || reading.kind !== 'measured' || !hit) return { kind: 'unknown' };
  const reachable = reachableElements(reading.chain, node);
  if (reachable.some((element) => isTargetElement(element, node))) return { kind: 'target' };
  if (!hasName(node) && reachable.some((element) => !hasName(element) && nests(element, node))) {
    return { kind: 'unknown' };
  }
  return { kind: 'other', receiver: describeReceiver(hit) };
}

/**
 * The chain up to the first element that carries an identifier other than the target's. That
 * element is another control, and the touch reaches it before any ancestor, so neither it nor an
 * element above it can confirm the target.
 */
function reachableElements(
  chain: readonly TouchReceiverChainElement[],
  node: Pick<SnapshotNode, 'identifier'>,
): readonly TouchReceiverChainElement[] {
  const identifier = normalizedText(node.identifier);
  const other = chain.findIndex((element) => {
    const elementIdentifier = normalizedText(element.identifier);
    return elementIdentifier !== '' && elementIdentifier !== identifier;
  });
  return other < 0 ? chain : chain.slice(0, other);
}

/**
 * A named target is the element that carries its identifier, or, when the element has no
 * identifier, its label, and whose frame nests with the snapshot rect either way. A snapshot clips
 * the rect of a partly scrolled-out target to the visible area, and the live frame is whole. An
 * element without the target's name never confirms it. An unnamed target is only an unnamed
 * element at the same position.
 */
function isTargetElement(
  element: TouchReceiverChainElement,
  node: Pick<SnapshotNode, 'identifier' | 'label' | 'rect'>,
): boolean {
  if (!hasName(node)) {
    return !hasName(element) && areCapturedRectsAtSamePosition(element.rect, node.rect);
  }
  if (!nests(element, node)) return false;
  if (normalizedText(element.identifier)) return true;
  const label = normalizedText(node.label);
  return label !== '' && normalizedText(element.label) === label;
}

function hasName(element: Pick<TouchReceiverChainElement, 'identifier' | 'label'>): boolean {
  return normalizedText(element.identifier) !== '' || normalizedText(element.label) !== '';
}

function nests(element: TouchReceiverChainElement, node: Pick<SnapshotNode, 'rect'>): boolean {
  return (
    isCapturedRectWithin(node.rect, element.rect) || isCapturedRectWithin(element.rect, node.rect)
  );
}

function normalizedText(text: string | undefined): string {
  return text?.replaceAll(/\s+/g, ' ').trim() ?? '';
}

function describeReceiver(element: TouchReceiverChainElement): TouchReceiverElement {
  return {
    ...(element.identifier ? { identifier: element.identifier } : {}),
    ...(element.label ? { label: element.label } : {}),
    rect: element.rect,
  };
}

/**
 * The pre-dispatch touch receiver read of one press: one live hit test at the tap point on the
 * caller's request-bound `querySelector` operation, scoped to the session's application. A
 * simulator reads every press. A physical device reads only a control nested in a larger touch
 * control, since each read there is a device round trip. A failed read of any kind answers
 * `unknown`.
 */
export async function probeIosTouchReceiver(params: {
  session: SessionState;
  target: TouchReceiverTarget;
  querySelector: QuerySelectorRuntimeOperations['querySelector'];
  execution: SnapshotRuntimeExecution;
  /** The admission read's own signal: cancellation and the request deadline end the native read. */
  signal?: AbortSignal;
}): Promise<TouchReceiverVerdict> {
  const { session, target, querySelector, execution, signal } = params;
  if (session.device.kind !== 'simulator' && !target.nestedTouchControl) {
    return { kind: 'inapplicable' };
  }
  const targetRect = target.node.rect;
  if (!targetRect) return { kind: 'unknown' };
  try {
    const { touchReceiver } = await querySelector({
      probe: 'touchReceiver',
      point: target.point,
      targetRect,
      ...(signal ? { signal } : {}),
      ...(session.appBundleId === undefined
        ? {}
        : { options: { appBundleId: session.appBundleId } }),
      execution,
    });
    return classifyTouchReceiverReading(touchReceiver, target.node);
  } catch {
    return { kind: 'unknown' };
  }
}
