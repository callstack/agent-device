import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { areRectsApproximatelyEqual } from '@agent-device/kernel/rect-center';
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
 * one element of the chain is the target: its frame is the target's frame, and no name of it
 * contradicts the target's. The identifier decides when both carry one, else the label decides
 * when both carry one. Any other measured chain names the element hit at the point as the receiver.
 */
export function classifyTouchReceiverReading(
  reading: TouchReceiverReading | undefined,
  node: Pick<SnapshotNode, 'identifier' | 'label' | 'rect'>,
): TouchReceiverVerdict {
  if (reading?.kind === 'windowed') return { kind: 'inapplicable' };
  const hit = reading?.kind === 'measured' ? reading.chain[0] : undefined;
  if (!reading || reading.kind !== 'measured' || !hit) return { kind: 'unknown' };
  if (reading.chain.some((element) => isTargetElement(element, node))) return { kind: 'target' };
  return { kind: 'other', receiver: describeReceiver(hit) };
}

function isTargetElement(
  element: TouchReceiverChainElement,
  node: Pick<SnapshotNode, 'identifier' | 'label' | 'rect'>,
): boolean {
  if (!areRectsApproximatelyEqual(element.rect, node.rect)) return false;
  const identifier = normalizedText(node.identifier);
  const elementIdentifier = normalizedText(element.identifier);
  if (identifier && elementIdentifier) return elementIdentifier === identifier;
  const label = normalizedText(node.label);
  const elementLabel = normalizedText(element.label);
  return !label || !elementLabel || elementLabel === label;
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
