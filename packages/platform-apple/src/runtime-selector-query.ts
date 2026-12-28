import type { TouchReceiverVerdict } from '@agent-device/contracts/backend';
import type {
  HittabilityProbeReading,
  ReadTouchReceiverInput,
  TouchReceiverElement,
  TouchReceiverReading,
  QuerySelectorInput,
  QuerySelectorNodeReading,
  QuerySelectorResult,
  SelectorObservationRuntimeOperations,
} from '@agent-device/contracts/selector-observation-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { parseRect } from '@agent-device/kernel/record';
import type { RunnerCallOptions } from '@agent-device/contracts/interactor-types';
import { classifyTouchReceiverReading } from './touch-receiver-reading.ts';

type AppleSelectorQueryRequest = Readonly<{
  device: DeviceInfo;
  signal: AbortSignal;
}>;

/**
 * The runner's live, tree-independent node read. The daemon never asks the runner a question
 * itself: an owner that exposes this conditional operation answers with the geometry the runner
 * measured right now, which is what lets the shared off-screen guard (#1542) overturn a false
 * refusal produced by a stale bulk tree. A refusal or a miss stays a miss — this read rescues,
 * it never relaxes a genuine verdict, and it never mutates the device.
 *
 * The runner is scoped to an application when the request names one, exactly as the retired
 * daemon-side probe scoped its own call; an unscoped query keeps the runner's own semantics.
 */
export function bindAppleQuerySelectorRuntime(
  request: AppleSelectorQueryRequest,
): Pick<SelectorObservationRuntimeOperations, 'querySelector'> {
  return Object.freeze({
    querySelector: async (input: QuerySelectorInput): Promise<QuerySelectorResult> => {
      const signal = input.signal
        ? AbortSignal.any([request.signal, input.signal])
        : request.signal;
      signal.throwIfAborted();
      // Same projection bindAppleFindTextRuntime builds: the execution context is exactly the
      // runner-call fields, with the composed signal replacing the caller's own.
      const surface = input.options?.surface ?? input.execution?.surface;
      const options: RunnerCallOptions = {
        ...input.execution,
        ...(surface === undefined ? {} : { surface }),
        signal,
      };
      // Deferred exactly like the retired daemon-side edge: the runner client binds its host at
      // evaluation, so mechanics load on the first read, never with the runtime façade.
      const { queryAppleRunnerSelector } = await import('./core/runner-selector-query.ts');
      const data = await queryAppleRunnerSelector(
        request.device,
        input.selector,
        input.options?.appBundleId,
        options,
        input.probe,
      );
      if (input.probe === 'hittability') {
        const hittability = readHittabilityProbe(data);
        return Object.freeze({
          found: data.found === true,
          ...(hittability ? { hittability } : {}),
        });
      }
      const node = readQuerySelectorNode(data);
      return Object.freeze({
        found: data.found === true,
        ...(node ? { node } : {}),
      });
    },
  });
}

export function bindAppleReadTouchReceiverRuntime(
  request: AppleSelectorQueryRequest,
): Pick<SelectorObservationRuntimeOperations, 'readTouchReceiver'> {
  return Object.freeze({
    readTouchReceiver: async (input: ReadTouchReceiverInput): Promise<TouchReceiverVerdict> => {
      const signal = input.signal
        ? AbortSignal.any([request.signal, input.signal])
        : request.signal;
      signal.throwIfAborted();
      const surface = input.options?.surface ?? input.execution?.surface;
      const options: RunnerCallOptions = {
        ...input.execution,
        ...(surface === undefined ? {} : { surface }),
        signal,
      };
      const { readAppleRunnerTouchReceiver } = await import('./core/runner-selector-query.ts');
      const data = await readAppleRunnerTouchReceiver(
        request.device,
        input.target.point,
        input.target.node.rect,
        input.options?.appBundleId,
        options,
      );
      return classifyTouchReceiverReading(
        readTouchReceiver(data),
        input.target.node,
        input.target.parent,
      );
    },
  });
}

function readHittabilityProbe(data: Record<string, unknown>): HittabilityProbeReading | undefined {
  const { matchCount, hittable, rect } = data;
  if (typeof matchCount !== 'number') return undefined;
  const frame = parseRect(rect);
  return Object.freeze({
    matchCount,
    ...(typeof hittable === 'boolean' ? { hittable } : {}),
    ...(frame ? { rect: frame } : {}),
  });
}

function readTouchReceiver(data: Record<string, unknown>): TouchReceiverReading {
  if (data.receiverRead === 'windowed') return Object.freeze({ kind: 'windowed' });
  if (data.receiverRead !== 'measured') {
    return Object.freeze({ kind: 'failed' });
  }
  const chain = readTouchReceiverElementList(data.receiverChain);
  if (!chain || chain.length === 0) {
    return Object.freeze({ kind: 'failed' });
  }
  let pastCover: TouchReceiverElement[] | undefined;
  if (data.receiverPastCover !== undefined) {
    pastCover = readTouchReceiverElementList(data.receiverPastCover);
    if (!pastCover) return Object.freeze({ kind: 'failed' });
    if (pastCover.length === 0) pastCover = undefined;
  }
  return Object.freeze({
    kind: 'measured',
    chain,
    ...(pastCover ? { pastCover } : {}),
  });
}

// The element list a `touchReceiver` read carries. Undefined when the list is malformed: not an
// array, or any element without a usable rect. An empty list is well-formed; whether it carries
// evidence is the caller's rule.
function readTouchReceiverElementList(value: unknown): TouchReceiverElement[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const elements: TouchReceiverElement[] = [];
  for (const entry of value) {
    const element = readTouchReceiverElement(entry);
    if (!element) return undefined;
    elements.push(element);
  }
  return elements;
}

function readTouchReceiverElement(entry: unknown): TouchReceiverElement | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const { identifier, label, rect, virtualContainer, isElement, type } = entry as Record<
    string,
    unknown
  >;
  const frame = parseRect(rect);
  if (!frame) return undefined;
  const container = readVirtualContainer(virtualContainer);
  return Object.freeze({
    ...(typeof identifier === 'string' ? { identifier } : {}),
    ...(typeof label === 'string' ? { label } : {}),
    rect: frame,
    ...(container ? { virtualContainer: container } : {}),
    ...(typeof isElement === 'boolean' ? { isElement } : {}),
    ...(typeof type === 'string' ? { type } : {}),
  });
}

function readVirtualContainer(
  value: unknown,
): TouchReceiverElement['virtualContainer'] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { identifier, rect } = value as Record<string, unknown>;
  if (typeof identifier !== 'string' || !identifier.trim()) return undefined;
  const frame = parseRect(rect);
  if (!frame) return undefined;
  return Object.freeze({ identifier, rect: frame });
}

function readQuerySelectorNode(
  data: Record<string, unknown>,
): QuerySelectorNodeReading | undefined {
  const nodes = data.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const node = nodes[0];
  if (!node || typeof node !== 'object') return undefined;
  const rect = parseRect((node as { rect?: unknown }).rect);
  if (!rect) return undefined;
  return Object.freeze({
    rect,
    hittable: (node as { hittable?: unknown }).hittable === true,
  });
}
