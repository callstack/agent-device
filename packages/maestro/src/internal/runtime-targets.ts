import type { Rect, SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { createSnapshotVisibility } from '@agent-device/contracts/snapshot';
import type { MaestroSelector } from './program-ir.ts';
import type { MaestroRuntimePlatform } from './runtime-target-policy.ts';
import {
  matchMaestroCandidatesWithResolver,
  rankMaestroCandidates,
  rankVisibleMaestroMatches,
  selectMaestroSnapshotMatch,
  selectMaestroSnapshotNode,
  usableRect,
  type MaestroRankedCandidates,
} from './runtime-target-ranking.ts';
import { createMaestroSnapshotResolver } from './runtime-selector-resolution.ts';
import { pointInsideRect, stripUndefined } from './shared.ts';
import { isMaestroNodeVisible } from './snapshot-policy.ts';
import { hasMaestroRecursiveRelations as hasRecursiveRelations } from './selector-relations.ts';
import { orderMaestroClickableFirst, resolveMaestroClickability } from './runtime-clickability.ts';

export type MaestroSnapshotTargetQuery = {
  selector: MaestroSelector;
  allowAtomicSelectorDispatch?: boolean;
};

export type MaestroTargetEvidence = {
  selector: MaestroSelector;
  matched: boolean;
  visible: boolean;
  candidateCount: number;
  ref?: string;
};

/** Why a target resolution produced no actionable element, kept distinct from the matched/visible observation outcome. */
export type MaestroTargetFailureReason =
  | 'selector-did-not-match'
  | 'no-visible-match'
  | 'index-out-of-range'
  | 'no-usable-geometry';

type MaestroInteractivePresentation = {
  snapshot: SnapshotState;
  presentedIndexesBySourceIndex: ReadonlyMap<number, readonly number[]>;
};

type PresentedNodeLookup = ReturnType<typeof createPresentedNodeLookup>;

export type MaestroTargetResolution =
  | {
      ok: true;
      node: SnapshotNode;
      rect: Rect;
      matches: number;
      dispatchCandidates: number;
      evidence: MaestroTargetEvidence;
    }
  | {
      ok: false;
      message: string;
      failureReason: MaestroTargetFailureReason;
      evidence: MaestroTargetEvidence;
    };

export function resolveMaestroTargetFromSnapshot(
  snapshot: SnapshotState,
  query: MaestroSnapshotTargetQuery,
  platform: MaestroRuntimePlatform,
  options: {
    interactiveBounds?: boolean;
    presentation?: MaestroInteractivePresentation;
    confirmedUnindexedExistence?: boolean;
  } = {},
): MaestroTargetResolution {
  const presentedNodes =
    platform === 'ios' && options.presentation
      ? createPresentedNodeLookup(options.presentation)
      : undefined;
  const candidates = rankTargetCandidates(
    snapshot,
    query,
    platform,
    presentedNodes,
    options.confirmedUnindexedExistence,
  );
  if (!candidates.parentMatched) {
    return {
      ok: false,
      message: 'Maestro childOf parent did not match.',
      failureReason: 'selector-did-not-match',
      evidence: buildMaestroTargetEvidence(query, candidates.matches, [], undefined),
    };
  }
  const { matches, ranked: rankedMatches } = candidates;
  const target = presentedNodes
    ? selectMaestroSnapshotNode(rankedMatches, query.selector.index)
    : selectMaestroSnapshotMatch(rankedMatches, query.selector.index)?.node;
  const evidence = buildMaestroTargetEvidence(query, matches, rankedMatches, target);
  if (!target) {
    if (candidates.uncertain) throw candidates.uncertain;
    return failedTargetResolution(query, matches, rankedMatches, evidence);
  }
  const presentedTarget = presentedNodes
    ? selectMaestroSnapshotMatch(presentedNodes.visibleForSource(target), undefined)
    : null;
  const semanticRect = usableRect(target);
  const rect = options.interactiveBounds
    ? (presentedTarget?.rect ?? semanticRect)
    : (semanticRect ?? presentedTarget?.rect);
  if (!rect) {
    if (candidates.uncertain) throw candidates.uncertain;
    return {
      ok: false,
      message: 'Maestro target did not provide usable geometry.',
      failureReason: 'no-usable-geometry',
      evidence,
    };
  }

  return {
    ok: true,
    node: target,
    rect,
    matches: rankedMatches.length,
    dispatchCandidates: atomicDispatchCandidates(
      platform,
      query,
      presentedNodes,
      semanticRect,
      rankedMatches,
      presentedTarget,
    ),
    evidence,
  };
}

function rankTargetCandidates(
  snapshot: SnapshotState,
  query: MaestroSnapshotTargetQuery,
  platform: MaestroRuntimePlatform,
  presentedNodes: PresentedNodeLookup | undefined,
  confirmedUnindexedExistence: boolean | undefined,
): MaestroRankedCandidates {
  if (presentedNodes) {
    return rankPresentedMaestroCandidates(
      snapshot,
      query,
      presentedNodes,
      confirmedUnindexedExistence,
    );
  }
  return rankMaestroCandidates(snapshot, query.selector, platform, {}, confirmedUnindexedExistence);
}

function atomicDispatchCandidates(
  platform: MaestroRuntimePlatform,
  query: MaestroSnapshotTargetQuery,
  presentedNodes: PresentedNodeLookup | undefined,
  semanticRect: Rect | undefined,
  rankedMatches: SnapshotNode[],
  presentedTarget: { node: SnapshotNode; rect: Rect } | null,
): number {
  if (
    platform !== 'ios' ||
    !query.allowAtomicSelectorDispatch ||
    hasMaestroRecursiveRelations(query.selector) ||
    !presentedNodes
  ) {
    return 0;
  }
  return countInteractionDispatchCandidates(semanticRect, rankedMatches, presentedTarget);
}

export const hasMaestroRecursiveRelations = hasRecursiveRelations;

function createPresentedNodeLookup(presentation: MaestroInteractivePresentation): {
  isVisible: (node: SnapshotNode) => boolean;
  visibleForSource: (node: SnapshotNode) => SnapshotNode[];
} {
  const visibility = createSnapshotVisibility(presentation.snapshot.nodes);
  const presentedByIndex = visibility.nodeByIndex;
  const visibleBySourceIndex = new Map<number, SnapshotNode[]>();
  const forSource = (semanticNode: SnapshotNode): SnapshotNode[] => {
    return (presentation.presentedIndexesBySourceIndex.get(semanticNode.index) ?? []).flatMap(
      (presentedIndex) => {
        const node = presentedByIndex.get(presentedIndex);
        return node ? [node] : [];
      },
    );
  };
  const visibleForSource = (node: SnapshotNode): SnapshotNode[] => {
    const cached = visibleBySourceIndex.get(node.index);
    if (cached) return cached;
    const visible = forSource(node).filter((presentedNode) =>
      isMaestroNodeVisible(presentedNode, visibility, 'ios'),
    );
    visibleBySourceIndex.set(node.index, visible);
    return visible;
  };
  return { visibleForSource, isVisible: (node) => visibleForSource(node).length > 0 };
}

function rankPresentedMaestroCandidates(
  snapshot: SnapshotState,
  query: MaestroSnapshotTargetQuery,
  presentedNodes: ReturnType<typeof createPresentedNodeLookup>,
  confirmedUnindexedExistence = false,
): MaestroRankedCandidates {
  const clickability = resolveMaestroClickability(snapshot, 'ios');
  const resolver = createMaestroSnapshotResolver(
    snapshot,
    {},
    {
      orderUnindexed: (matches) => orderMaestroClickableFirst(matches, clickability),
      confirmedUnindexedExistence,
    },
  );
  const scoped = matchMaestroCandidatesWithResolver(query.selector, resolver);
  const visible = scoped.matches.filter(presentedNodes.isVisible);
  return {
    ...scoped,
    visible,
    clickability,
    ranked: rankVisibleMaestroMatches(
      visible,
      query.selector,
      'ios',
      resolver.visibility,
      clickability,
    ),
  };
}

function failedTargetResolution(
  query: MaestroSnapshotTargetQuery,
  matches: SnapshotNode[],
  rankedMatches: SnapshotNode[],
  evidence: MaestroTargetEvidence,
): MaestroTargetResolution {
  if (matches.length > 0 && rankedMatches.length === 0) {
    return {
      ok: false,
      message: `Maestro selector matched ${matches.length} element(s), but none were visible.`,
      failureReason: 'no-visible-match',
      evidence,
    };
  }
  const index = query.selector.index;
  if (rankedMatches.length > 0) {
    // Visible matches exist, so the miss comes from applying `index` or from
    // degenerate candidate geometry rather than from the selector itself.
    if (index !== undefined && selectMaestroSnapshotNode(rankedMatches, index) === undefined) {
      return {
        ok: false,
        message: `Maestro selector matched ${rankedMatches.length} visible element(s); index ${index} is out of range.`,
        failureReason: 'index-out-of-range',
        evidence,
      };
    }
    return {
      ok: false,
      message: 'Maestro target did not provide usable geometry.',
      failureReason: 'no-usable-geometry',
      evidence,
    };
  }
  return {
    ok: false,
    message: 'Maestro selector did not match.',
    failureReason: 'selector-did-not-match',
    evidence,
  };
}

function countInteractionDispatchCandidates(
  semanticRect: Rect | undefined,
  rankedCandidates: SnapshotNode[],
  presentedTarget: { node: SnapshotNode; rect: Rect } | null,
): number {
  if (rankedCandidates.length !== 1) return rankedCandidates.length;
  return semanticRect &&
    presentedTarget &&
    presentedTarget.node.hittable !== false &&
    haveSameTapPoint(presentedTarget.rect, semanticRect)
    ? 1
    : 0;
}

function haveSameTapPoint(left: Rect, right: Rect): boolean {
  const leftPoint = pointInsideRect(left);
  const rightPoint = pointInsideRect(right);
  return leftPoint.x === rightPoint.x && leftPoint.y === rightPoint.y;
}

function buildMaestroTargetEvidence(
  query: MaestroSnapshotTargetQuery,
  matches: SnapshotNode[],
  visibleMatches: SnapshotNode[],
  target: SnapshotNode | undefined,
): MaestroTargetEvidence {
  return stripUndefined({
    selector: query.selector,
    matched: matches.length > 0,
    visible: visibleMatches.length > 0,
    candidateCount: matches.length,
    ref: target?.ref,
  });
}
