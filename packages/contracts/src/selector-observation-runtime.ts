import type { Rect } from '@agent-device/kernel/snapshot';
import type { TouchReceiverTarget, TouchReceiverVerdict } from './backend.ts';
import type { ElementSelectorKey } from './interactor-types.ts';
import type { RuntimeOperationFact } from './platform-runtime.ts';
import type { SessionSurface } from './session-surface.ts';
import type { SnapshotRuntimeExecution } from './snapshot-runtime.ts';

type ObservationInput = Readonly<{
  options?: Readonly<{ appBundleId?: string; surface?: SessionSurface }>;
  execution?: SnapshotRuntimeExecution;
  signal?: AbortSignal;
}>;

export type FindTextInput = ObservationInput & Readonly<{ text: string }>;

export type QuerySelectorInput = ObservationInput &
  Readonly<{
    selector: Readonly<{ key: ElementSelectorKey; value: string }>;
    /**
     * `hittability` swaps the read for the lean one-element probe: no property enumeration, no
     * hittable preference among matches. The answer is `QuerySelectorResult.hittability`.
     */
    probe?: 'hittability';
  }>;

export type ReadTouchReceiverInput = ObservationInput &
  Readonly<{
    target: TouchReceiverTarget;
  }>;

/**
 * Positive native observations are authoritative and preserve matches that an advertising owner's
 * bulk capture may omit. A negative observation means only "not proven by this owner"; the caller
 * must still consult its required canonical capture. Owners without a native text source report
 * that conditional operation unavailable and rely on their parity-proven capture path.
 */
export type SelectorObservationResult = Readonly<{ found: boolean }>;
export type FindTextResult = SelectorObservationResult;

/**
 * The live geometry the owner read for the matched node, projected to the two fields the
 * off-screen rescue consumes. Owners without a node-scoped live read report the operation
 * unavailable; the caller then refuses on its bulk-tree verdict unchanged.
 */
export type QuerySelectorNodeReading = Readonly<{
  rect: Rect;
  hittable: boolean;
}>;

/**
 * What the lean probe read: how many elements the selector matched (every match, hittable or not)
 * and, when exactly one matched, its live frame and `isHittable`.
 */
export type HittabilityProbeReading = Readonly<{
  matchCount: number;
  hittable?: boolean;
  rect?: Rect;
}>;

/**
 * What the live hit test read. `measured`: `chain` holds the element hit at the point, then its
 * ancestors, nearest first, up to the first one larger than the target that holds it — exactly the
 * walk that read ends there. `pastCover` holds the bounded parent run the walk reads past that
 * element when it carries no identity of its own (#5533): a child of the target can overflow it,
 * and the target then sits above the cover. The two parts carry different weight in the verdict:
 * `chain` confirms the target by the ordinary identity rules, while `pastCover` confirms only an
 * element at the target's own position within the capture band that carries the target's nonempty
 * identifier, or that is the first accessibility element of the walk and carries its label.
 * `windowed`: the app does not fill the screen, so the hit test and snapshot rects are in different
 * spaces. `failed`: the hit test or a read failed.
 */
export type TouchReceiverReading =
  | Readonly<{
      kind: 'measured';
      chain: readonly TouchReceiverElement[];
      pastCover?: readonly TouchReceiverElement[];
    }>
  | Readonly<{ kind: 'windowed' }>
  | Readonly<{ kind: 'failed' }>;

/** Identified virtual accessibility container backed by a hit-tested rendering surface. */
export type TouchReceiverVirtualContainer = Readonly<{ identifier: string; rect: Rect }>;

/** One element a touch receiver read found, in the space of snapshot rects. */
export type TouchReceiverElement = Readonly<{
  identifier?: string;
  label?: string;
  rect: Rect;
  virtualContainer?: TouchReceiverVirtualContainer;
  /** Whether it is an accessibility element, which hides its descendants. Absent when unreported. */
  isElement?: boolean;
  /** The type as snapshots publish it. Absent when unreported. */
  type?: string;
}>;

export type QuerySelectorResult = SelectorObservationResult &
  Readonly<{
    node?: QuerySelectorNodeReading;
    hittability?: HittabilityProbeReading;
  }>;

export type SelectorObservationRuntimeOperations = Readonly<{
  findText(input: FindTextInput): Promise<FindTextResult>;
  querySelector(input: QuerySelectorInput): Promise<QuerySelectorResult>;
  readTouchReceiver(input: ReadTouchReceiverInput): Promise<TouchReceiverVerdict>;
}>;
export type FindTextRuntimeOperations = Pick<SelectorObservationRuntimeOperations, 'findText'>;
export type QuerySelectorRuntimeOperations = Pick<
  SelectorObservationRuntimeOperations,
  'querySelector'
>;
export type ReadTouchReceiverRuntimeOperations = Pick<
  SelectorObservationRuntimeOperations,
  'readTouchReceiver'
>;

export type SelectorObservationRuntimeOperationFacts = Readonly<{
  findText: RuntimeOperationFact;
  querySelector: RuntimeOperationFact;
  readTouchReceiver?: RuntimeOperationFact;
}>;

export function selectorObservationRuntimeOperationFacts(
  input: SelectorObservationRuntimeOperationFacts,
): SelectorObservationRuntimeOperationFacts {
  return Object.freeze({
    findText: input.findText,
    querySelector: input.querySelector,
    ...(input.readTouchReceiver ? { readTouchReceiver: input.readTouchReceiver } : {}),
  });
}
