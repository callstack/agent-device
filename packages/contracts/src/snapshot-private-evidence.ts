import type { RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import type { ReasonTable } from '@agent-device/kernel/errors';
import type { IosViewportEvidence } from './ios-snapshot.ts';

/** Why coordinate-derived input is refused on top of the capture it was measured from. */
const SCREEN_ORIGIN_REFUSAL_REASONS = {
  // The capture never established where its window sits on screen, so coordinates are unverifiable.
  windowOriginUnknown: { reason: 'window-origin-unknown' },
} as const satisfies ReasonTable<'snapshot'>;

/**
 * Capture-local clickability facts for consumers that reproduce Maestro's private
 * TreeNode semantics. This is deliberately kept outside the regular SnapshotNode:
 * the fact is retained by object identity, and only raw Android nodes serialize it.
 */
export type SnapshotClickabilityEvidence =
  | {
      kind: 'exact';
      provider: 'android-helper';
      clickableByNodeIndex: ReadonlyMap<number, boolean | undefined>;
      /** Long-press fact from the same helper report, keyed like `clickableByNodeIndex`. */
      longClickableByNodeIndex: ReadonlyMap<number, boolean | undefined>;
    }
  | {
      kind: 'divergence';
      provider: 'apple-xctest';
      reason: 'maestro-clickable-not-exposed-by-provider';
    };

export type AndroidSiblingOrderEvidence = { group: number; order: number };

export type SnapshotOcclusionContextEvidence = {
  /** Broad normalized presentation input retained when the public result is scoped. */
  nodes: readonly RawSnapshotNode[];
  /** Public input node index to its corresponding index in `nodes`. */
  sourceIndexByNodeIndex: ReadonlyMap<number, number>;
  /** Source nodes in the content layer behind a focused AndroidX drawer. */
  androidDrawerBackground?: ReadonlySet<number>;
  /** Exact Android order plus an opaque original-sibling group (API 24+). */
  androidSiblingOrderByNodeIndex?: ReadonlyMap<number, AndroidSiblingOrderEvidence>;
};

/**
 * TalkBack's swipe order estimated for each Android application window, as presented node indexes.
 * A stop the presentation hides is listed by its first presented descendant that is not a stop.
 */
export type SnapshotScreenReaderOrderEvidence = {
  windows: ReadonlyArray<{
    nodeIndexes: readonly number[];
    /** Stops with no presented node of their own or below them, left out of `nodeIndexes`. */
    omittedStops: number;
  }>;
};

export type SnapshotScreenReaderOrderSource = () =>
  | SnapshotScreenReaderOrderEvidence
  | undefined
  | Promise<SnapshotScreenReaderOrderEvidence | undefined>;

/** Complete text-input geometry measured before iOS semantic projection; absent means unknown. */
export type SnapshotTextInputGeometry = Readonly<{ rects: readonly Rect[] }>;

type SnapshotPrivateEvidence = {
  viewport?: IosViewportEvidence;
  completeTree?: readonly RawSnapshotNode[];
  textInputGeometry?: SnapshotTextInputGeometry;
  clickability?: SnapshotClickabilityEvidence;
  occlusionContext?: SnapshotOcclusionContextEvidence;
  /** Computed on first read: only `audit` reads it, so a regular snapshot never pays for it. */
  screenReaderOrder?: SnapshotScreenReaderOrderSource;
};

const privateEvidenceBySnapshotObject = new WeakMap<object, SnapshotPrivateEvidence>();

/** Refuses coordinate-derived input when the capture could not establish its screen origin. */
export async function assertSnapshotScreenOrigin(owner: object, label: string): Promise<void> {
  const viewport = readSnapshotViewportEvidence(owner);
  if (viewport && viewport.kind !== 'reported') {
    const { AppError, discloseDispatch } = await import('@agent-device/kernel/errors');
    throw discloseDispatch(
      new AppError('COMMAND_FAILED', `${label} has no established screen-coordinate origin`, {
        reason: SCREEN_ORIGIN_REFUSAL_REASONS.windowOriginUnknown.reason,
        hint: 'Take a fresh snapshot after the accessibility channel recovers, or use screenshot to choose screen coordinates.',
      }),
      'no',
    );
  }
}

/** The producer's viewport authority for this exact capture, retained outside public node data. */
export function attachSnapshotViewportEvidence<T extends object>(
  owner: T,
  viewport: IosViewportEvidence,
): T {
  return attachSnapshotPrivateEvidence(owner, { viewport });
}

export function readSnapshotViewportEvidence(
  owner: object | null | undefined,
): IosViewportEvidence | undefined {
  return owner ? privateEvidenceBySnapshotObject.get(owner)?.viewport : undefined;
}

export function copySnapshotViewportEvidence<T extends object>(
  source: object | null | undefined,
  target: T,
): T {
  const viewport = readSnapshotViewportEvidence(source);
  const completeTree = readSnapshotCompleteTree(source);
  if (completeTree) attachSnapshotCompleteTree(target, completeTree);
  return viewport ? attachSnapshotViewportEvidence(target, viewport) : target;
}

export function attachSnapshotCompleteTree<T extends object>(
  owner: T,
  completeTree: readonly RawSnapshotNode[],
): T {
  return attachSnapshotPrivateEvidence(owner, { completeTree });
}

export function readSnapshotCompleteTree(
  owner: object | null | undefined,
): readonly RawSnapshotNode[] | undefined {
  return owner ? privateEvidenceBySnapshotObject.get(owner)?.completeTree : undefined;
}

function attachSnapshotPrivateEvidence<T extends object>(
  owner: T,
  evidence: SnapshotPrivateEvidence,
): T {
  privateEvidenceBySnapshotObject.set(owner, {
    ...privateEvidenceBySnapshotObject.get(owner),
    ...evidence,
  });
  return owner;
}

export function attachSnapshotClickabilityEvidence<T extends object>(
  owner: T,
  evidence: SnapshotClickabilityEvidence,
): T {
  return attachSnapshotPrivateEvidence(owner, { clickability: evidence });
}

export function readSnapshotClickabilityEvidence(
  owner: object | null | undefined,
): SnapshotClickabilityEvidence | undefined {
  return owner ? privateEvidenceBySnapshotObject.get(owner)?.clickability : undefined;
}

export function copySnapshotClickabilityEvidence<T extends object>(
  source: object | null | undefined,
  target: T,
): T {
  const evidence = readSnapshotClickabilityEvidence(source);
  return evidence ? attachSnapshotClickabilityEvidence(target, evidence) : target;
}

export function attachSnapshotOcclusionContextEvidence<T extends object>(
  owner: T,
  evidence: SnapshotOcclusionContextEvidence,
): T {
  return attachSnapshotPrivateEvidence(owner, { occlusionContext: evidence });
}

export function readSnapshotOcclusionContextEvidence(
  owner: object | null | undefined,
): SnapshotOcclusionContextEvidence | undefined {
  return owner ? privateEvidenceBySnapshotObject.get(owner)?.occlusionContext : undefined;
}

/** Attaches the estimate as a computation that runs once, on the first read. */
export function attachSnapshotScreenReaderOrderEvidence<T extends object>(
  owner: T,
  compute: SnapshotScreenReaderOrderSource,
): T {
  // Dropped after the run, so the capture tree it closes over is not kept with the snapshot.
  let pending: typeof compute | undefined = compute;
  let evidence: ReturnType<SnapshotScreenReaderOrderSource>;
  const screenReaderOrder = () => {
    if (pending) {
      evidence = pending();
      pending = undefined;
    }
    return evidence;
  };
  return attachSnapshotPrivateEvidence(owner, { screenReaderOrder });
}

export async function readSnapshotScreenReaderOrderEvidence(
  owner: object | null | undefined,
): Promise<SnapshotScreenReaderOrderEvidence | undefined> {
  return owner ? privateEvidenceBySnapshotObject.get(owner)?.screenReaderOrder?.() : undefined;
}

/** Carries the estimate without computing it. */
export function copySnapshotScreenReaderOrderEvidence<T extends object>(
  source: object | null | undefined,
  target: T,
): T {
  const screenReaderOrder = source
    ? privateEvidenceBySnapshotObject.get(source)?.screenReaderOrder
    : undefined;
  return screenReaderOrder ? attachSnapshotPrivateEvidence(target, { screenReaderOrder }) : target;
}

export function attachSnapshotTextInputGeometry<T extends object>(
  owner: T,
  geometry: SnapshotTextInputGeometry,
): T {
  return attachSnapshotPrivateEvidence(owner, { textInputGeometry: geometry });
}

export function readSnapshotTextInputGeometry(
  owner: object | null | undefined,
): SnapshotTextInputGeometry | undefined {
  return owner ? privateEvidenceBySnapshotObject.get(owner)?.textInputGeometry : undefined;
}
