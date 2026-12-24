import type {
  IosTargetActivation,
  PresentedSurface,
  SnapshotKeyboardBandFact,
  SnapshotNode,
  SnapshotPresentation,
  SnapshotQualityNote,
  SnapshotQualityVerdict,
  SnapshotRefMinting,
  SnapshotCaptureScale,
  SnapshotViewportSize,
} from '@agent-device/kernel/snapshot';
import {
  isSnapshotBackend,
  snapshotProducerFacts,
  snapshotRoleDialect,
  type SnapshotBackend,
  type SnapshotProducer,
  type SnapshotProducerRegistry,
  type SnapshotProvenance,
} from './snapshot-producers.ts';
import type { IosSystemSurfaceProvenance } from './ios-system-surface.ts';

export {
  isSnapshotBackend,
  snapshotRoleDialect,
  type SnapshotBackend,
  type SnapshotProducer,
  type SnapshotProducerRegistry,
  type SnapshotProvenance,
};

type OptionalProducerProvenance<Pair> = Pair extends {
  backend: infer Backend;
  producer: infer Producer;
}
  ? { backend: Backend; producer?: Producer }
  : never;

/**
 * The provenance carrier for {@link SnapshotState}: the producer may be absent (a client-side
 * fallback that rebuilds a state from a bare backend result knows the channel and nothing more),
 * but a present pair still has to come from the {@link SnapshotProvenance} table — the channel
 * may not carry a foreign producer.
 */
export type SnapshotStateProvenance =
  | OptionalProducerProvenance<SnapshotProvenance>
  | { backend?: undefined; producer?: undefined };

/**
 * The provenance a capture hands to the daemon snapshot assembly: either nothing is known about
 * the origin, or the WHOLE pair is. A channel that arrived without its producer would leave the
 * assembly guessing who presented the tree, which is exactly the backend-name presentation
 * policy #2199 deleted — so it does not compile. Every production capture satisfies this: the
 * interactor boundary (`SnapshotResult`) already carries {@link SnapshotProvenance}.
 */
export type SnapshotCaptureProvenance =
  | SnapshotProvenance
  | { backend?: undefined; producer?: undefined };

/**
 * Narrows a provenance-carrying value to just its pair without decorrelating the two fields
 * (reading `backend` and `producer` separately would lose the pairing for the type system).
 */
export function snapshotStateProvenance(
  value: SnapshotStateProvenance | undefined,
): SnapshotStateProvenance {
  if (value === undefined || value.backend === undefined) return {};
  switch (value.backend) {
    case 'xctest':
      return { backend: value.backend, producer: value.producer };
    case 'android':
      return { backend: value.backend, producer: value.producer };
    case 'harmonyos-arkui':
      return { backend: value.backend, producer: value.producer };
    case 'macos-helper':
      return { backend: value.backend, producer: value.producer };
    case 'linux-atspi':
      return { backend: value.backend, producer: value.producer };
    case 'web':
      return { backend: value.backend, producer: value.producer };
  }
}

export function usesMobileSnapshotPresentation(backend: SnapshotBackend | undefined): boolean {
  return (
    backend === undefined ||
    backend === 'xctest' ||
    backend === 'android' ||
    backend === 'harmonyos-arkui'
  );
}

/**
 * An occluding system surface a capture shows instead of app content, one shape for every platform.
 * Android reports an overlay (notification shade, quick settings) without a host identity. iOS
 * reports the registered in-place host it serves (#2438).
 */
export type SnapshotSystemSurface =
  | Readonly<{ kind: 'android-system-overlay' }>
  | IosSystemSurfaceProvenance;

/**
 * The surface host bundle id a capture scopes comparisons by, or undefined when the surface carries
 * no host identity (ordinary app content or an Android system overlay).
 */
export function systemSurfaceBundleId(
  surface: SnapshotSystemSurface | undefined,
): string | undefined {
  if (surface === undefined) return undefined;
  switch (surface.kind) {
    case 'android-system-overlay':
      return undefined;
    case 'web-auth':
    case 'payment':
    case 'in-app-purchase':
      return surface.bundleId;
  }
}

/** Maps Android capture metadata to the shared occluding-surface model when it reports one. */
export function androidSnapshotSystemSurface(
  metadata: Readonly<{ systemSurfaceOnly?: boolean }> | undefined,
): SnapshotSystemSurface | undefined {
  return metadata?.systemSurfaceOnly === true ? { kind: 'android-system-overlay' } : undefined;
}

export type SnapshotState = {
  nodes: SnapshotNode[];
  createdAt: number;
  truncated?: boolean;
  snapshotQuality?: SnapshotQualityVerdict;
  snapshotQualityNotes?: SnapshotQualityNote[];
  comparisonSafe?: boolean;
  presentationKey?: string;
  /** The presentation this capture was taken with; absent means the default full tree. */
  presentation?: SnapshotPresentation;
  /** Opaque equality key for iOS acquisition and presentation lineage. */
  comparisonKey?: string;
  /** Opaque key for quiet pairs when the strict key carries a per-capture unknown-generation ID. */
  quietComparisonKey?: string;
  /** The capture producer guarantees ordered acquisition without replaying an earlier tree. */
  orderedAcquisition?: true;
  /**
   * The occluding system surface this capture describes instead of app content. Consumers that
   * surface this tree to the agent disclose it through
   * `@agent-device/contracts/system-surface-disclosure`. Two captures that name different iOS
   * hosts describe different surfaces and are never compared as the same presentation.
   */
  systemSurface?: SnapshotSystemSurface;
  /**
   * Android: the producer proved this capture a complete read of the current hierarchy, taken after
   * it cleared the platform node cache. Absent proves nothing.
   */
  freshTraversal?: true;
  /**
   * iOS: whether this capture read a modal presentation over the app's own content (#3565), decided
   * on the acquired tree before interactive filtering, compaction, depth, or scope, so every view of
   * one screen carries one value. `'absent'` is read, never defaulted; an unreadable or unexplained
   * capture answers `'unknown'`. Settle's presented-surface confirmation arms on this fact.
   */
  presentedSurface?: PresentedSurface;
  /**
   * iOS and Android: keyboard observations made during acquisition. Measured and derived frames
   * take precedence over reconstruction from the presented tree. Visibility-only and unknown facts
   * carry no band; missing nodes or an omitted fact never establish absence.
   */
  keyboard?: SnapshotKeyboardBandFact;
  /**
   * The box these rects are measured in, as the producer measured it (#3182). The state is the carrier
   * the response reads, so the stored tree and the published `viewport` are one fact rather than two:
   * a consumer of a stored capture — a later diff, a re-read of the session's tree — gets the box the
   * producer measured instead of inferring one from the largest rect still on screen.
   */
  viewport?: SnapshotViewportSize;
  /**
   * Screenshot pixels per rect unit, when the producer published one (a TV app page's CSS px). The
   * state carries it beside `viewport` so every projection of a stored tree onto a capture uses the
   * producer's scale. See {@link SnapshotCaptureScale}.
   */
  captureScale?: SnapshotCaptureScale;
  /**
   * Rect units per density-independent pixel of the surface these rects are measured in: 1 where the
   * producer publishes points (Apple), the display's density where it publishes physical pixels
   * (Android). A consumer that reads a layout constant written in dp — LogBox's 10-unit banner inset
   * — can only check it on a device-pixel tree with this fact, so the state carries it beside
   * `viewport`. Absent means the producer published nothing, which reads as 1.
   */
  rectUnitsPerDp?: number;
  /**
   * iOS: this capture's own command found the session app out of foreground and the runner
   * activated it before answering, so an earlier observation in the session described whatever held
   * the foreground instead (#2682). Consumers that surface this tree disclose the repair.
   */
  targetActivation?: IosTargetActivation;
  /** What post-gesture stabilization proved about the gesture before this capture. */
  postGestureOutcome?: PostGestureOutcome;
} & SnapshotStateProvenance;

/** The gesture a post-gesture outcome fact names: the command and its positionals. */
export type PostGestureAction = { action: string; positionals: string[] };

/**
 * `unsettled`: the surface was still changing when the stabilization deadline expired.
 * `no-effect`: the settled surface still matches the pre-gesture tree (#1600).
 * `loading`: an app launch's budget expired before its tree showed a first screen; the tree may be
 * a launch or loading surface.
 */
export type PostGestureOutcome = {
  kind: 'unsettled' | 'no-effect' | 'loading';
  gesture: PostGestureAction;
};

const POST_GESTURE_OUTCOME_KINDS: Readonly<Record<PostGestureOutcome['kind'], true>> = {
  unsettled: true,
  'no-effect': true,
  loading: true,
};

/** Reads a published post-gesture outcome off the wire; anything malformed is no outcome. */
export function readPostGestureOutcome(value: unknown): PostGestureOutcome | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, gesture } = value as Record<string, unknown>;
  if (typeof kind !== 'string' || !Object.hasOwn(POST_GESTURE_OUTCOME_KINDS, kind))
    return undefined;
  if (typeof gesture !== 'object' || gesture === null) return undefined;
  const { action, positionals } = gesture as Record<string, unknown>;
  if (typeof action !== 'string' || !Array.isArray(positionals)) return undefined;
  if (!positionals.every((positional) => typeof positional === 'string')) return undefined;
  return { kind: kind as PostGestureOutcome['kind'], gesture: { action, positionals } };
}

/**
 * Whether a tree with this outcome may not show the surface at rest: it was still changing, or the
 * launched app was still loading. Such a tree proves no absence and serves no cache.
 */
export function isPostGestureRestUnproven(outcome: PostGestureOutcome | undefined): boolean {
  return outcome?.kind === 'unsettled' || outcome?.kind === 'loading';
}

/**
 * A capture taken at once to recover or widen `previous` reads the same moment after the same
 * gesture, so it carries that capture's outcome.
 */
export function inheritPostGestureOutcome<T extends SnapshotState>(
  previous: SnapshotState,
  recapture: T,
): T {
  recapture.postGestureOutcome ??= previous.postGestureOutcome;
  return recapture;
}

/**
 * The ref-minting mode of a capture, from the pair that produced it. The projection that publishes a
 * tree and the projection that later re-attaches refs to it both read it here, so they cannot
 * disagree about which producers own their ref namespace.
 *
 * It reads the producer and not the platform channel, per the rule the provenance table states:
 * several producers can feed one channel with different guarantees, and a second web adapter
 * (webdriver-backed, or anything else that lands on this channel) mints no refs of its own — it
 * needs dense numbering, which a channel-keyed check would silently take away from it. The
 * parameter is the whole pair or nothing, so a caller cannot present a channel and leave this to
 * guess who acquired the tree.
 */
export function snapshotRefMinting(
  provenance: SnapshotCaptureProvenance | undefined,
): SnapshotRefMinting {
  const producer = provenance?.producer;
  return producer === undefined ? 'dense' : (snapshotProducerFacts(producer)?.refs ?? 'dense');
}

export function buildSnapshotNodeMap<T extends { index: number }>(
  nodes: readonly T[],
): Map<number, T> {
  return new Map(nodes.map((node) => [node.index, node]));
}

/**
 * Walks from the given node through its parent chain and returns the first
 * non-null value produced by `resolve`. Returning null from `resolve` skips
 * that ancestor and continues walking toward the root. Parents are resolved
 * by snapshot index (not array position) with an array-offset fallback, and
 * a visited set guards against parent-linkage cycles.
 */
export function findSnapshotAncestor<T>(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  nodeByIndex: ReadonlyMap<number, SnapshotNode>,
  resolve: (ancestor: SnapshotNode) => T | null,
): T | null {
  let current: SnapshotNode | undefined = node;
  const visited = new Set<number>();
  while (typeof current.parentIndex === 'number' && !visited.has(current.index)) {
    visited.add(current.index);
    current = nodeByIndex.get(current.parentIndex) ?? nodes[current.parentIndex];
    if (!current) return null;
    const result = resolve(current);
    if (result !== null) return result;
  }
  return null;
}

/** Returns the nearest ancestor matching `predicate`; false means keep walking. */
export function findNearestAncestor(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  predicate: (ancestor: SnapshotNode) => boolean,
): SnapshotNode | null {
  return findSnapshotAncestor(nodes, node, buildSnapshotNodeMap(nodes), (ancestor) =>
    predicate(ancestor) ? ancestor : null,
  );
}
