import type { CommandFlags } from '@agent-device/contracts/command';
import {
  copySnapshotViewportEvidence,
  readSnapshotOcclusionContextEvidence,
  readSnapshotTextInputGeometry,
  attachSnapshotTextInputGeometry,
  snapshotCaptureAnnotationsFrom,
  publicSnapshotCaptureAnnotations,
  type AndroidSnapshotBackendMetadata,
} from '@agent-device/contracts/capture';
import { isAndroidInputMethodNode } from '@agent-device/contracts/android-input-ownership';
import {
  attachRefs,
  buildSnapshotPresentationKey,
  SNAPSHOT_PRESENTATION_OPTION_KEYS,
  snapshotOptionsFromFlags,
  type SnapshotPresentation,
  type SnapshotPresentationFlagInput,
  type IosTargetActivation,
  type PresentedSurface,
  type RawSnapshotNode,
  type SnapshotKeyboardBandFact,
  type SnapshotCaptureScale,
  type SnapshotViewportSize,
  type SnapshotQualityNote,
} from '@agent-device/kernel/snapshot';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import {
  snapshotRefMinting,
  type SnapshotBackend,
  type SnapshotCaptureProvenance,
  snapshotStateProvenance,
  type SnapshotState,
} from '@agent-device/contracts/snapshot';
import {
  annotateCoveredSnapshotNodes,
  annotateSnapshotNodesCoveredByPolicy,
} from './snapshot-occlusion.ts';
import { coveredAndroidReplacementNodeIndexes } from './snapshot/android-replacement-surface-occlusion.ts';
import { scopeSnapshotNodes } from './snapshot-desktop-projection.ts';
import { normalizeSnapshotTree, pruneGroupNodes } from './snapshot-tree-ingestion.ts';
import {
  iosSnapshotComparisonIdentityKey,
  iosSnapshotQuietComparisonKey,
} from './ios-snapshot-planning.ts';
import type { IosSystemSurfaceProvenance } from '@agent-device/contracts/ios-system-surface';
import type { IosSnapshotComparisonIdentity } from '@agent-device/contracts/ios-snapshot';

/** The presentation `flags` capture with; absent flags read as the default full tree. */
export function snapshotPresentationOptionsFromFlags(
  flags: SnapshotPresentationFlagInput | undefined,
): SnapshotPresentation {
  return snapshotOptionsFromFlags(flags, SNAPSHOT_PRESENTATION_OPTION_KEYS);
}

/**
 * The ONE daemon assembly of a captured tree (ADR 0004 / #1797): normalize, group prune,
 * post-wire scope for backends that do not scope in their own projection, occlusion annotation,
 * refs. Every consumer of a captured tree — the
 * snapshot command, selector captures, settle observation, Android blocking-dialog recovery —
 * goes through here, so no two call sites can disagree about what a snapshot contains.
 *
 * The assembly does not present. iOS acquisitions are presented exactly once, by the snapshot
 * engine, before they reach here (#2199 / #2188 invariant 2), and a capture arrives with its
 * whole provenance pair so no branch here can rediscover who presented it.
 *
 * Kept below the daemon-server type cycle on purpose: it needs no session state.
 */
export function buildSnapshotState(
  data: {
    nodes?: RawSnapshotNode[];
    truncated?: boolean;
    quality?: unknown;
    qualityNotes?: SnapshotQualityNote[];
    comparisonIdentity?: IosSnapshotComparisonIdentity;
    systemSurface?: IosSystemSurfaceProvenance;
    /** Foreground repair this capture's own command performed (#2682). */
    targetActivation?: IosTargetActivation;
    /** The keyboard band the producer measured, carried to the state the tap guards read (#2660). */
    keyboard?: SnapshotKeyboardBandFact;
    /** The box the producer measured the rects in (#3182), carried to the response that reads this state. */
    viewport?: SnapshotViewportSize;
    /** Screenshot pixels per rect unit, carried beside `viewport` to every projection of this state. */
    captureScale?: SnapshotCaptureScale;
    /**
     * iOS: the producer's reading of a modal presentation over the app (#3565), decided on the
     * acquired tree so every projection of one screen carries the same value.
     */
    presentedSurface?: PresentedSurface;
  } & SnapshotCaptureProvenance,
  flags:
    | (Pick<CommandFlags, 'snapshotDepth' | 'snapshotInteractiveOnly' | 'snapshotRaw'> &
        Partial<Pick<CommandFlags, 'snapshotScope'>>)
    | undefined,
): SnapshotState {
  const rawNodes = data?.nodes ?? [];
  const snapshotRaw = flags?.snapshotRaw;
  const backendAnnotatedNodes = annotateBackendReplacementSurfaces(
    data,
    rawNodes,
    snapshotRaw === true,
  );
  const normalizedNodes = normalizeSnapshotTree(
    snapshotRaw ? backendAnnotatedNodes : pruneGroupNodes(backendAnnotatedNodes),
  );
  const scopedNodes =
    flags?.snapshotScope && backendScopesAfterWire(data?.backend)
      ? scopeSnapshotNodes(normalizedNodes, flags.snapshotScope)
      : normalizedNodes;
  const annotations = snapshotCaptureAnnotationsFrom(data);
  const presentation = snapshotPresentationOptionsFromFlags(flags);
  const nodes = attachRefs(
    snapshotRaw
      ? scopedNodes
      : annotateUnmeasuredSnapshotNodes(
          annotateCoveredSnapshotNodes(scopedNodes, {
            ...overlayOptionsForBackend(data?.backend),
            producer: data?.producer,
          }),
        ),
    snapshotRefMinting(data),
  );
  const textInputGeometry = readSnapshotTextInputGeometry(data.nodes);
  if (textInputGeometry) attachSnapshotTextInputGeometry(nodes, textInputGeometry);
  copySnapshotViewportEvidence(data.nodes, nodes);
  return {
    nodes,
    truncated: data?.truncated,
    createdAt: Date.now(),
    ...snapshotStateProvenance(data),
    ...publicSnapshotCaptureAnnotations({
      quality: annotations.quality,
      qualityNotes: annotations.qualityNotes,
    }),
    ...snapshotComparisonKeys(data.comparisonIdentity),
    ...(data.systemSurface ? { systemSurface: data.systemSurface } : {}),
    ...(data.presentedSurface ? { presentedSurface: data.presentedSurface } : {}),
    ...(data.targetActivation ? { targetActivation: data.targetActivation } : {}),
    ...(data.keyboard ? { keyboard: data.keyboard } : {}),
    ...snapshotStateGeometry(data, annotations),
    presentationKey: buildSnapshotPresentationKey(presentation),
    presentation,
    // Only broad Android snapshots become freshness baselines. If the user asked for a scoped
    // or filtered view, preserve that output contract but avoid pretending it is safe for
    // route-level comparisons on the next capture.
    comparisonSafe: isAndroidComparisonSafeSnapshot(data?.backend, flags),
  };
}

function snapshotComparisonKeys(
  identity: IosSnapshotComparisonIdentity | undefined,
): Pick<SnapshotState, 'comparisonKey' | 'quietComparisonKey'> {
  if (!identity) return {};
  const quietComparisonKey = iosSnapshotQuietComparisonKey(identity);
  return {
    comparisonKey: iosSnapshotComparisonIdentityKey(identity),
    ...(quietComparisonKey === undefined ? {} : { quietComparisonKey }),
  };
}

function snapshotStateGeometry(
  data: Readonly<{ viewport?: SnapshotViewportSize; captureScale?: SnapshotCaptureScale }>,
  annotations: Readonly<{ androidSnapshot?: AndroidSnapshotBackendMetadata }>,
): Pick<SnapshotState, 'viewport' | 'captureScale' | 'rectUnitsPerDp'> {
  return {
    ...(data.viewport ? { viewport: data.viewport } : {}),
    ...(data.captureScale ? { captureScale: data.captureScale } : {}),
    ...(isUsableUnitScale(annotations.androidSnapshot?.pixelDensity)
      ? { rectUnitsPerDp: annotations.androidSnapshot?.pixelDensity }
      : {}),
  };
}

/** Only a real density read converts a dp constant; anything else leaves the rects in their own units. */
function isUsableUnitScale(value: number | undefined): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * The hint a node carries when the rect it is published with has no area. That is not evidence
 * that the node is off screen, but nothing confirms that it is on screen either: a scroll view
 * keeps its scrolled-out content in the tree with a zero-area frame (#4451), as SpringBoard keeps
 * another page's icons (#3841).
 */
const UNMEASURED_PRESENTATION_HINT = 'unmeasured';

function annotateUnmeasuredSnapshotNodes(nodes: RawSnapshotNode[]): RawSnapshotNode[] {
  return nodes.map((node) =>
    node.rect && !isPositiveFiniteRect(node.rect)
      ? {
          ...node,
          presentationHints: [...(node.presentationHints ?? []), UNMEASURED_PRESENTATION_HINT],
        }
      : node,
  );
}

function annotateBackendReplacementSurfaces(
  owner: object & { backend?: SnapshotBackend },
  nodes: RawSnapshotNode[],
  raw: boolean,
): RawSnapshotNode[] {
  return owner.backend === 'android' && !raw
    ? annotateAndroidReplacementSurfaces(owner, nodes)
    : nodes;
}

function overlayOptionsForBackend(backend: SnapshotBackend | undefined) {
  return backend === 'android' ? { isAdditionalOverlayNode: isAndroidInputMethodNode } : {};
}

function annotateAndroidReplacementSurfaces(
  owner: object,
  nodes: RawSnapshotNode[],
): RawSnapshotNode[] {
  const context = readSnapshotOcclusionContextEvidence(owner);
  const coveredSourceIndexes = coveredAndroidReplacementNodeIndexes(
    context?.nodes ?? nodes,
    context?.androidSiblingOrderByNodeIndex,
  );
  return annotateSnapshotNodesCoveredByPolicy(nodes, (node) => {
    const sourceIndex = context?.sourceIndexByNodeIndex.get(node.index) ?? node.index;
    return coveredSourceIndexes.has(sourceIndex);
  });
}

/**
 * Scope resolves once per snapshot, and this names the channels that still need the post-wire
 * pass. Every other channel scopes inside its own projection — Android and the macOS helper at
 * capture, iOS in the snapshot engine — and a second pass would re-match inside an already-scoped
 * tree and hand the two layers different no-match semantics (#1832 C2). Naming the channels that
 * need the pass rather than the ones that do not keeps iOS out of post-wire scope planning
 * entirely, so the list shrinks as a channel takes ownership instead of growing by exclusion
 * (#2199).
 */
function backendScopesAfterWire(backend: SnapshotBackend | undefined): boolean {
  return (
    backend === undefined ||
    backend === 'linux-atspi' ||
    backend === 'harmonyos-arkui' ||
    backend === 'web'
  );
}

function isAndroidComparisonSafeSnapshot(
  backend: SnapshotBackend | undefined,
  flags:
    | (Pick<CommandFlags, 'snapshotDepth' | 'snapshotInteractiveOnly' | 'snapshotRaw'> &
        Partial<Pick<CommandFlags, 'snapshotScope'>>)
    | undefined,
): boolean {
  return (
    backend === 'android' &&
    flags?.snapshotInteractiveOnly !== true &&
    typeof flags?.snapshotDepth !== 'number' &&
    !flags?.snapshotScope
  );
}
