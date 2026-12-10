import type {
  TouchReceiverElement,
  TouchReceiverTarget,
  TouchReceiverVerdict,
} from '@agent-device/contracts/backend';
import type { RunnerCallOptions } from '@agent-device/contracts/interactor-types';
import type {
  ReadTouchReceiverInput,
  TouchRuntimeOperations,
} from '@agent-device/contracts/touch-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { parseRect } from '@agent-device/kernel/record';
import {
  areCapturedRectsAtSamePosition,
  isCapturedRectWithin,
} from '@agent-device/kernel/rect-center';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';

type AppleTouchReceiverRequest = Readonly<{
  device: DeviceInfo;
  signal: AbortSignal;
}>;

type TargetNode = TouchReceiverTarget['node'];

/**
 * What the runner's hit test read. `measured`: the element hit at the point, then its ancestors,
 * nearest first, up to the first one larger than the target that holds it. `windowed`: the app
 * does not fill the screen, so the hit test and snapshot rects are in different spaces. `failed`:
 * the hit test or a read failed.
 */
export type TouchReceiverReading =
  | Readonly<{ kind: 'measured'; chain: readonly TouchReceiverElement[] }>
  | Readonly<{ kind: 'windowed' }>
  | Readonly<{ kind: 'failed' }>;

/** The runner's `touchReceiver` hit test at the tap point, classified against the target node. */
export function bindAppleTouchReceiverRuntime(
  request: AppleTouchReceiverRequest,
): Pick<TouchRuntimeOperations, 'readTouchReceiver'> {
  return Object.freeze({
    readTouchReceiver: async (input: ReadTouchReceiverInput): Promise<TouchReceiverVerdict> => {
      const signal = input.signal
        ? AbortSignal.any([request.signal, input.signal])
        : request.signal;
      signal.throwIfAborted();
      const options: RunnerCallOptions = { ...input.execution, signal };
      // The runner client binds its host at evaluation, so mechanics load on the first read.
      const { readAppleRunnerTouchReceiver } = await import('./core/runner-selector-query.ts');
      const data = await readAppleRunnerTouchReceiver(
        request.device,
        input.target.point,
        input.target.node.rect,
        input.appBundleId,
        options,
      );
      return classifyTouchReceiverReading(readTouchReceiver(data), input.target.node);
    },
  });
}

function readTouchReceiver(data: Record<string, unknown>): TouchReceiverReading {
  if (data.receiverRead === 'windowed') return Object.freeze({ kind: 'windowed' });
  if (data.receiverRead !== 'measured' || !Array.isArray(data.receiverChain)) {
    return Object.freeze({ kind: 'failed' });
  }
  const chain = data.receiverChain.map(readTouchReceiverElement);
  if (chain.length === 0 || chain.some((element) => !element)) {
    return Object.freeze({ kind: 'failed' });
  }
  return Object.freeze({ kind: 'measured', chain: chain as TouchReceiverElement[] });
}

function readTouchReceiverElement(entry: unknown): TouchReceiverElement | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const { identifier, label, rect } = entry as Record<string, unknown>;
  const frame = parseRect(rect);
  if (!frame) return undefined;
  return Object.freeze({
    ...(typeof identifier === 'string' ? { identifier } : {}),
    ...(typeof label === 'string' ? { label } : {}),
    rect: frame,
  });
}

/**
 * The touch reaches the target when an element of the chain is the target and no element below it
 * carries another identifier. An unnamed target that only nests with an unnamed element cannot be
 * told apart from it, so that read is unknown.
 */
export function classifyTouchReceiverReading(
  reading: TouchReceiverReading,
  node: TargetNode,
): TouchReceiverVerdict {
  if (reading.kind === 'windowed') return { kind: 'inapplicable' };
  const chain = reading.kind === 'measured' ? reading.chain : [];
  const hit = chain[0];
  if (!hit) return { kind: 'unknown' };
  const reachable = reachableElements(chain, node);
  if (reachable.some((element) => isTargetElement(element, node))) return { kind: 'target' };
  if (!hasName(node) && reachable.some((element) => !hasName(element) && nests(element, node))) {
    return { kind: 'unknown' };
  }
  return { kind: 'other', receiver: hit };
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
