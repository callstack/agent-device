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
  createMaestroPositionUncertainty,
  selectMaestroPositionMatches,
  type MaestroPositionRelation,
} from './runtime-target-position.ts';
import { matchesMaestroTypedSelector, type MaestroFlatSelector } from './runtime-target-policy.ts';
import {
  createMaestroSelectorIndeterminateError,
  MAESTRO_SELECTOR_REGEX_REASONS,
  matchesMaestroRegex,
  requiresExactMaestroRegexMatch,
} from './selector-regex.ts';

export type MaestroSelectorResolution = {
  /** Relation-composed matches in snapshot order, before this selector's own index. */
  readonly matches: SnapshotNode[];
  /** Matches after applying this selector's own index or no-index ordering policy. */
  readonly indexed: SnapshotNode[];
  readonly parentMatched: boolean;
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

type UncertainNodes = ReadonlySet<SnapshotNode>;
type CandidateMatch = boolean | 'uncertain';
type RelationMatch = (node: SnapshotNode) => CandidateMatch;
type SelectorEntry = Omit<MaestroSelectorResolution, 'uncertain'> & {
  uncertainNodes?: UncertainNodes;
  uncertainIndexed?: UncertainNodes;
};

type MaestroPositionResolution = {
  ordered: SnapshotNode[];
  match: RelationMatch;
  uncertain: boolean;
};

/** Resolve a recursive selector graph once for one immutable snapshot. */
export function createMaestroSnapshotResolver(
  snapshot: SnapshotState,
  probe: MaestroResolutionProbe = {},
  options: MaestroResolutionOptions = {},
): MaestroSnapshotResolver {
  const visibility = createSnapshotVisibility(snapshot.nodes, probe);
  probe.onVisibilityContextCreated?.();
  const selectorCache = new WeakMap<MaestroSelector, SelectorEntry>();
  const resolving = new WeakSet<MaestroSelector>();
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
    const { indexed, uncertainIndexed } = resolveEntry(anchor);
    const ordered = selectMaestroPositionMatches(snapshot.nodes, relation, indexed);
    const candidateIndexes = new Set(ordered.map((node) => node.index));
    const uncertainAtPosition =
      uncertainIndexed && createMaestroPositionUncertainty(relation, uncertainIndexed);
    const resolution: MaestroPositionResolution = {
      ordered,
      match: (node) =>
        candidateIndexes.has(node.index) || (uncertainAtPosition?.(node) ? 'uncertain' : false),
      uncertain: uncertainIndexed !== undefined,
    };
    cache.set(anchor, resolution);
    return resolution;
  };

  const resolvePosition = (
    relation: MaestroPositionRelation,
    anchor: MaestroSelector,
  ): SnapshotNode[] => {
    const { ordered, uncertain } = resolvePositionEntry(relation, anchor);
    if (uncertain) throw createMaestroSelectorIndeterminateError();
    return ordered;
  };

  const resolveEntry = (selector: MaestroSelector): SelectorEntry => {
    const cached = selectorCache.get(selector);
    if (cached) return cached;
    if (resolving.has(selector)) {
      throw new AppError('INVALID_ARGS', 'Maestro selector relations cannot contain cycles.');
    }
    resolving.add(selector);
    try {
      probe.onSelectorComputed?.(selector);
      const { matches, possible, uncertainNodes, parentMatched } = resolveWithoutOwnIndex(
        snapshot,
        selector,
        parentOf,
        ancestorIndexes,
        resolveEntry,
        resolvePositionEntry,
      );
      const selection =
        possible && uncertainNodes && selector.index !== undefined
          ? selectPossiblyIndexedMatches(possible, uncertainNodes, selector.index)
          : {
              indexed: selectMaestroIndexedMatches(matches, selector.index, options.orderUnindexed),
              uncertainIndexed: uncertainNodes,
            };
      const entry = { matches, uncertainNodes, parentMatched, ...selection };
      selectorCache.set(selector, entry);
      return entry;
    } finally {
      resolving.delete(selector);
    }
  };

  const resolve = (selector: MaestroSelector): MaestroSelectorResolution => {
    const { matches, indexed, parentMatched, uncertainNodes } = resolveEntry(selector);
    const uncertain = uncertainNodes && createMaestroSelectorIndeterminateError();
    if (
      uncertain &&
      (!options.confirmedUnindexedExistence || selector.index !== undefined || !matches.length)
    ) {
      throw uncertain;
    }
    return { matches, indexed, parentMatched, ...(uncertain ? { uncertain } : {}) };
  };

  return { visibility, resolve, resolvePosition };
}

function resolveWithoutOwnIndex(
  snapshot: SnapshotState,
  selector: MaestroSelector,
  parentOf: (node: SnapshotNode) => SnapshotNode | undefined,
  ancestorIndexes: (node: SnapshotNode) => ReadonlySet<number>,
  resolve: (selector: MaestroSelector) => SelectorEntry,
  resolvePosition: (
    relation: MaestroPositionRelation,
    anchor: MaestroSelector,
  ) => MaestroPositionResolution,
): {
  matches: SnapshotNode[];
  possible?: SnapshotNode[];
  uncertainNodes?: UncertainNodes;
  parentMatched: boolean;
} {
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
  let uncertainNodes: Set<SnapshotNode> | undefined;
  let parentMatched = true;
  const narrow = (resolveFilter: () => RelationMatch): void => {
    if (narrowed?.length === 0) return;
    const match = resolveFilter();
    narrowed = (narrowed ?? snapshot.nodes).filter((node) => {
      const result = match(node);
      if (result === false) uncertainNodes?.delete(node);
      if (result === 'uncertain') (uncertainNodes ??= new Set()).add(node);
      return result !== false;
    });
  };
  if (childOf) {
    narrow(() => {
      const { indexed, uncertainIndexed } = resolve(childOf);
      parentMatched = indexed.length > 0 || uncertainIndexed !== undefined;
      const parentIndexes = new Set(indexed.map((node) => node.index));
      const possibleParents = new Set<number>();
      for (const node of uncertainIndexed ?? []) possibleParents.add(node.index);
      return (node) => {
        const ancestors = ancestorIndexes(node);
        return (
          setsIntersect(ancestors, parentIndexes) ||
          (setsIntersect(ancestors, possibleParents) ? 'uncertain' : false)
        );
      };
    });
  }
  if (containsChild) {
    narrow(() => {
      const { indexed, uncertainIndexed } = resolve(containsChild);
      const parents = new Set(indexed.map((node) => parentOf(node)?.index));
      const possibleParents = new Set<number | undefined>();
      for (const node of uncertainIndexed ?? []) possibleParents.add(parentOf(node)?.index);
      return (node) =>
        parents.has(node.index) || (possibleParents.has(node.index) ? 'uncertain' : false);
    });
  }
  for (const nested of containsDescendants ?? []) {
    narrow(() => {
      const { indexed, uncertainIndexed } = resolve(nested);
      const indexes = collectContainingAncestorIndexes(indexed, ancestorIndexes);
      const possibleAncestors = collectContainingAncestorIndexes(
        uncertainIndexed ?? [],
        ancestorIndexes,
      );
      return (node) =>
        indexes.has(node.index) || (possibleAncestors.has(node.index) ? 'uncertain' : false);
    });
  }
  for (const [relation, anchor] of positionalSelectors(selector)) {
    narrow(() => resolvePosition(relation, anchor).match);
  }
  return {
    ...resolveLeafMatches(narrowed ?? snapshot.nodes, leaf, selector.index, uncertainNodes),
    parentMatched,
  };
}

function resolveLeafMatches(
  scope: readonly SnapshotNode[],
  leaf: MaestroFlatSelector,
  index: MaestroSelector['index'],
  uncertainNodes: Set<SnapshotNode> | undefined,
): Omit<ReturnType<typeof resolveWithoutOwnIndex>, 'parentMatched'> {
  if (scope.length === 0) return { matches: [] };
  const hasLeaf = hasMaestroLeafSelectorFields(leaf);
  const matches: SnapshotNode[] = [];
  let possible: SnapshotNode[] | undefined;
  let leafMatched = false;
  for (const node of scope) {
    const result = hasLeaf ? matchLeaf(node, leaf) : true;
    if (result === false) {
      uncertainNodes?.delete(node);
      continue;
    }
    if (result === true) leafMatched = true;
    if (result === 'uncertain') (uncertainNodes ??= new Set()).add(node);
    if (uncertainNodes?.has(node)) {
      if (index !== undefined) (possible ??= [...matches]).push(node);
    } else {
      matches.push(node);
      possible?.push(node);
    }
  }
  if (!leafMatched) {
    const longPattern = [leaf.id, leaf.text].find(
      (pattern) => pattern !== undefined && requiresExactMaestroRegexMatch(pattern),
    );
    if (longPattern !== undefined) matchesMaestroRegex('', longPattern);
  }
  return {
    matches,
    possible,
    uncertainNodes: uncertainNodes?.size ? uncertainNodes : undefined,
  };
}

function matchLeaf(node: SnapshotNode, leaf: MaestroFlatSelector): CandidateMatch {
  try {
    return matchesMaestroTypedSelector(node, leaf);
  } catch (error) {
    if (!isIndeterminateRegexError(error)) throw error;
    return 'uncertain';
  }
}

function isIndeterminateRegexError(error: unknown): error is AppError {
  return (
    error instanceof AppError &&
    error.details?.reason === MAESTRO_SELECTOR_REGEX_REASONS.indeterminate.reason
  );
}

function collectContainingAncestorIndexes(
  nodes: Iterable<SnapshotNode>,
  ancestorIndexes: (node: SnapshotNode) => ReadonlySet<number>,
): Set<number> {
  const containingIndexes = new Set<number>();
  for (const node of nodes) {
    for (const index of ancestorIndexes(node)) containingIndexes.add(index);
  }
  return containingIndexes;
}

function setsIntersect(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (right.size) {
    for (const value of left) if (right.has(value)) return true;
  }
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

function selectPossiblyIndexedMatches(
  nodes: readonly SnapshotNode[],
  uncertain: UncertainNodes,
  index: number | string,
): Pick<SelectorEntry, 'indexed' | 'uncertainIndexed'> {
  const desiredIndex = resolveMaestroSelectorIndex(index);
  const possible = new Set<SnapshotNode>();
  let definiteBefore = 0;
  let uncertainBefore = 0;
  const ordered = sortMaestroMatchesForIndex(nodes);
  for (const node of ordered) {
    if (definiteBefore > desiredIndex) break;
    const isUncertain = uncertain.has(node);
    if (definiteBefore + uncertainBefore >= desiredIndex) {
      if (!isUncertain && uncertainBefore === 0) return { indexed: [node] };
      possible.add(node);
    }
    if (isUncertain) uncertainBefore += 1;
    else definiteBefore += 1;
  }
  return { indexed: [], ...(possible.size ? { uncertainIndexed: possible } : {}) };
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
