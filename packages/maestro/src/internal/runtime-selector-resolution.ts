import {
  createSnapshotVisibility,
  type SnapshotVisibility,
} from '@agent-device/contracts/snapshot';
import { AppError } from '@agent-device/kernel/errors';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { MaestroSelector } from './program-ir.ts';
import { hasMaestroLeafSelectorFields } from './selector-relations.ts';
import {
  selectMaestroPositionMatches,
  type MaestroPositionRelation,
} from './runtime-target-position.ts';
import { matchesMaestroTypedSelector, type MaestroFlatSelector } from './runtime-target-policy.ts';
import {
  MAESTRO_SELECTOR_REGEX_REASONS,
  matchesMaestroRegex,
  requiresExactMaestroRegexMatch,
} from './selector-regex.ts';

export type MaestroSelectorResolution = {
  /** Relation-composed matches in snapshot order, before this selector's own index. */
  readonly matches: SnapshotNode[];
  /** Matches after applying this selector's own index or no-index ordering policy. */
  readonly indexed: SnapshotNode[];
  readonly uncertain?: AppError;
};

export type MaestroResolutionProbe = {
  onVisibilityContextCreated?: () => void;
  onNodeMapBuilt?: () => void;
  onViewportRectsCollected?: () => void;
  onContainingRectFallback?: () => void;
  onSelectorComputed?: (selector: MaestroSelector) => void;
  onPositionComputed?: (relation: MaestroPositionRelation, anchor: MaestroSelector) => void;
};

export type MaestroResolutionOptions = {
  orderUnindexed?: (matches: readonly SnapshotNode[]) => SnapshotNode[];
  confirmedUnindexedExistence?: boolean;
};

export type MaestroSnapshotResolver = {
  readonly visibility: SnapshotVisibility;
  resolve(selector: MaestroSelector): MaestroSelectorResolution;
  resolvePosition(relation: MaestroPositionRelation, anchor: MaestroSelector): SnapshotNode[];
};

type MaestroPositionResolution = {
  ordered: SnapshotNode[];
  candidateIndexes: ReadonlySet<number>;
};

/** Resolve a recursive selector graph once for one immutable snapshot. */
export function createMaestroSnapshotResolver(
  snapshot: SnapshotState,
  probe: MaestroResolutionProbe = {},
  options: MaestroResolutionOptions = {},
): MaestroSnapshotResolver {
  const visibility = createSnapshotVisibility(snapshot.nodes, probe);
  probe.onVisibilityContextCreated?.();
  const selectorCache = new WeakMap<MaestroSelector, MaestroSelectorResolution>();
  const resolving = new WeakSet<MaestroSelector>();
  let resolutionDepth = 0;
  const ancestorIndexesByNode = new WeakMap<SnapshotNode, ReadonlySet<number>>();
  const positionCaches = new Map<
    MaestroPositionRelation,
    WeakMap<MaestroSelector, MaestroPositionResolution>
  >();

  const parentOf = (node: SnapshotNode): SnapshotNode | undefined =>
    node.parentIndex === undefined
      ? undefined
      : (visibility.nodeByIndex.get(node.parentIndex) ?? snapshot.nodes[node.parentIndex]);
  const ancestorIndexes = (node: SnapshotNode): ReadonlySet<number> => {
    const cached = ancestorIndexesByNode.get(node);
    if (cached) return cached;
    const indexes = new Set<number>();
    const visited = new Set<number>();
    let parent = parentOf(node);
    while (parent && !visited.has(parent.index)) {
      visited.add(parent.index);
      indexes.add(parent.index);
      parent = parentOf(parent);
    }
    ancestorIndexesByNode.set(node, indexes);
    return indexes;
  };

  const resolvePositionEntry = (
    relation: MaestroPositionRelation,
    anchor: MaestroSelector,
  ): MaestroPositionResolution => {
    let cache = positionCaches.get(relation);
    if (!cache) {
      cache = new WeakMap();
      positionCaches.set(relation, cache);
    }
    const cached = cache.get(anchor);
    if (cached) return cached;
    probe.onPositionComputed?.(relation, anchor);
    const ordered = selectMaestroPositionMatches(snapshot.nodes, relation, resolve(anchor).indexed);
    const resolution = {
      ordered,
      candidateIndexes: new Set(ordered.map((node) => node.index)),
    };
    cache.set(anchor, resolution);
    return resolution;
  };

  const resolvePosition = (
    relation: MaestroPositionRelation,
    anchor: MaestroSelector,
  ): SnapshotNode[] => resolvePositionEntry(relation, anchor).ordered;

  const resolvePositionIndexes = (
    relation: MaestroPositionRelation,
    anchor: MaestroSelector,
  ): ReadonlySet<number> => resolvePositionEntry(relation, anchor).candidateIndexes;

  const resolve = (selector: MaestroSelector): MaestroSelectorResolution => {
    const cached = selectorCache.get(selector);
    if (cached) return cached;
    if (resolving.has(selector)) {
      throw new AppError('INVALID_ARGS', 'Maestro selector relations cannot contain cycles.');
    }
    resolving.add(selector);
    const confirmedUnindexedExistence =
      resolutionDepth === 0 &&
      options.confirmedUnindexedExistence === true &&
      selector.index === undefined;
    resolutionDepth += 1;
    try {
      probe.onSelectorComputed?.(selector);
      const { matches, uncertain } = resolveWithoutOwnIndex(
        snapshot,
        selector,
        parentOf,
        ancestorIndexes,
        resolve,
        resolvePositionIndexes,
        confirmedUnindexedExistence,
      );
      const resolution = {
        matches,
        indexed: selectMaestroIndexedMatches(matches, selector.index, options.orderUnindexed),
        ...(uncertain ? { uncertain } : {}),
      };
      selectorCache.set(selector, resolution);
      return resolution;
    } finally {
      resolutionDepth -= 1;
      resolving.delete(selector);
    }
  };

  return { visibility, resolve, resolvePosition };
}

type ResolveSelector = (selector: MaestroSelector) => MaestroSelectorResolution;
type ResolvePositionIndexes = (
  relation: MaestroPositionRelation,
  anchor: MaestroSelector,
) => ReadonlySet<number>;

function resolveWithoutOwnIndex(
  snapshot: SnapshotState,
  selector: MaestroSelector,
  parentOf: (node: SnapshotNode) => SnapshotNode | undefined,
  ancestorIndexes: (node: SnapshotNode) => ReadonlySet<number>,
  resolve: ResolveSelector,
  resolvePositionIndexes: ResolvePositionIndexes,
  confirmedUnindexedExistence: boolean,
): { matches: SnapshotNode[]; uncertain?: AppError } {
  const {
    index: _index,
    childOf,
    below: _below,
    above: _above,
    leftOf: _leftOf,
    rightOf: _rightOf,
    containsChild,
    containsDescendants,
    ...leaf
  } = selector;
  let narrowed: SnapshotNode[] | undefined;
  let relationUncertainty: AppError | undefined;
  const narrow = (resolveFilter: () => (node: SnapshotNode) => boolean): void => {
    if (narrowed?.length === 0) return;
    try {
      narrowed = (narrowed ?? snapshot.nodes).filter(resolveFilter());
    } catch (error) {
      if (!isIndeterminateRegexError(error)) throw error;
      relationUncertainty ??= error;
    }
  };
  if (childOf) {
    narrow(() => {
      const parentIndexes = new Set(resolve(childOf).indexed.map((node) => node.index));
      return (node) => setsIntersect(ancestorIndexes(node), parentIndexes);
    });
  }
  if (containsChild) {
    narrow(() => {
      const matchedParentIndexes = new Set(
        resolve(containsChild)
          .indexed.map(parentOf)
          .filter((node): node is SnapshotNode => node !== undefined)
          .map((node) => node.index),
      );
      return (node) => matchedParentIndexes.has(node.index);
    });
  }
  for (const nested of containsDescendants ?? []) {
    narrow(() => {
      const indexes = collectContainingAncestorIndexes(resolve(nested).indexed, ancestorIndexes);
      return (node) => indexes.has(node.index);
    });
  }
  for (const [relation, anchor] of positionalSelectors(selector)) {
    narrow(() => {
      const relatedIndexes = resolvePositionIndexes(relation, anchor);
      return (node) => relatedIndexes.has(node.index);
    });
  }
  const scope = narrowed ?? snapshot.nodes;
  if (scope.length === 0) return { matches: [] };
  if (relationUncertainty) throw relationUncertainty;
  return resolveLeafMatches(scope, leaf, confirmedUnindexedExistence);
}

function resolveLeafMatches(
  scope: readonly SnapshotNode[],
  leaf: MaestroFlatSelector,
  confirmedUnindexedExistence: boolean,
): { matches: SnapshotNode[]; uncertain?: AppError } {
  if (!hasMaestroLeafSelectorFields(leaf)) return { matches: [...scope] };
  let uncertain: AppError | undefined;
  const matches = scope.filter((node) => {
    try {
      return matchesMaestroTypedSelector(node, leaf);
    } catch (error) {
      if (!isIndeterminateRegexError(error)) throw error;
      uncertain ??= error;
      return false;
    }
  });
  if (matches.length === 0) {
    const longPattern = [leaf.id, leaf.text].find(
      (pattern) => pattern !== undefined && requiresExactMaestroRegexMatch(pattern),
    );
    if (longPattern !== undefined) matchesMaestroRegex('', longPattern);
  }
  if (uncertain && (!confirmedUnindexedExistence || matches.length === 0)) throw uncertain;
  return { matches, ...(uncertain ? { uncertain } : {}) };
}

function isIndeterminateRegexError(error: unknown): error is AppError {
  return (
    error instanceof AppError &&
    error.details?.reason === MAESTRO_SELECTOR_REGEX_REASONS.indeterminate.reason
  );
}

function collectContainingAncestorIndexes(
  nodes: readonly SnapshotNode[],
  ancestorIndexes: (node: SnapshotNode) => ReadonlySet<number>,
): Set<number> {
  const containingIndexes = new Set<number>();
  for (const node of nodes) {
    for (const index of ancestorIndexes(node)) containingIndexes.add(index);
  }
  return containingIndexes;
}

function setsIntersect(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

function positionalSelectors(
  selector: MaestroSelector,
): Array<[MaestroPositionRelation, MaestroSelector]> {
  return [
    ['below', selector.below],
    ['above', selector.above],
    ['leftOf', selector.leftOf],
    ['rightOf', selector.rightOf],
  ].filter((entry): entry is [MaestroPositionRelation, MaestroSelector] => entry[1] !== undefined);
}

function selectMaestroIndexedMatches(
  matches: readonly SnapshotNode[],
  index: number | string | undefined,
  orderUnindexed: MaestroResolutionOptions['orderUnindexed'],
): SnapshotNode[] {
  if (index === undefined) return orderUnindexed ? orderUnindexed(matches) : [...matches];
  const selected = sortMaestroMatchesForIndex(matches)[resolveMaestroSelectorIndex(index)];
  return selected ? [selected] : [];
}

export function selectMaestroIndexedNode(
  matches: readonly SnapshotNode[],
  index: number | string | undefined,
): SnapshotNode | undefined {
  return index === undefined
    ? matches[0]
    : sortMaestroMatchesForIndex(matches)[resolveMaestroSelectorIndex(index)];
}

function sortMaestroMatchesForIndex(matches: readonly SnapshotNode[]): SnapshotNode[] {
  return [...matches].sort((left, right) => {
    const leftY = finiteCoordinate(left.rect?.y);
    const rightY = finiteCoordinate(right.rect?.y);
    if (leftY !== rightY) return leftY - rightY;
    return finiteCoordinate(left.rect?.x) - finiteCoordinate(right.rect?.x);
  });
}

function finiteCoordinate(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

function resolveMaestroSelectorIndex(value: number | string): number {
  const index = typeof value === 'number' ? value : Number(value.trim());
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new AppError('INVALID_ARGS', 'Maestro selector.index must be a non-negative integer.');
  }
  return index;
}
