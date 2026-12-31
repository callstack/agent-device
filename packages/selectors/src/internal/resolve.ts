import type { Platform, PublicPlatform } from '@agent-device/kernel/device';
import type { DisambiguationTiebreak } from '@agent-device/contracts/interaction';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { isIosRowTitleCandidate } from '@agent-device/capture-kit/ios-snapshot-engine';
import { createSnapshotVisibility, sharedReadableText } from '@agent-device/contracts/snapshot';
import { normalizeText } from './find.ts';
import { matchesSelector } from './match.ts';
import { roleSpellingsOfNode } from './node.ts';
import type { Selector, SelectorChain } from './parse.ts';
import type {
  SelectorDiagnostics,
  SelectorDisambiguationDisclosure,
  SelectorMatchOptions,
  SelectorResolutionOptions,
} from './public-resolution-types.ts';

/**
 * The parser-side twin of the façade's `SelectorResolution`: identical except
 * that the winning alternative is the `Selector` node itself, which the façade
 * flattens to its `raw` text before any consumer sees it. Only the fields that
 * differ are restated; everything else is shared with
 * `public-resolution-types.ts`.
 */
export type AstSelectorResolution = {
  node: SnapshotNode;
  selector: Selector;
  selectorIndex: number;
  matches: number;
  diagnostics: SelectorDiagnostics[];
  disambiguation?: SelectorDisambiguationDisclosure;
};

/**
 * A resolution together with the matched-node domain the SAME pass decided it
 * over, so a caller that needs both stops re-deriving the second one.
 *
 * `matchedNodes` describes the winning alternative when `resolution` is
 * non-null. When no alternative resolved, it describes the first alternative
 * that matched anything — the set `listSelectorChainMatches` reports, computed
 * here by the pass that already visited those nodes.
 *
 * `firstMatch` is the SAME "first alternative that matched anything" domain
 * `listSelectorChainMatches` reports, but populated unconditionally — a
 * uniqueness row can resolve from a LATER alternative than the one it first
 * matched (uniqueness skips an ambiguous alternative to try the next one), so
 * `firstMatch` and `matchedNodes`/`resolution` can name different
 * alternatives. A caller whose contract is "the first thing that matched",
 * not "what resolution bound to" (#1970), reads this instead of paying a
 * second whole-tree scan for `listSelectorChainMatches`.
 */
export type AstSelectorChainResolutionDomain = {
  resolution: AstSelectorResolution | null;
  matchedNodes: SnapshotNode[];
  firstMatch: AstSelectorChainMatchList | null;
};

export function resolveSelectorChainDomain(
  nodes: SnapshotState['nodes'],
  chain: SelectorChain,
  options: SelectorResolutionOptions,
): AstSelectorChainResolutionDomain {
  const normal = resolveSelectorChainPass(nodes, chain, options, collectMatches);
  if (normal.firstMatch !== null || options.platform !== 'ios') return normal;
  return resolveSelectorChainPass(nodes, chain, options, collectDescendantLabelMatches);
}

function resolveSelectorChainPass(
  nodes: SnapshotState['nodes'],
  chain: SelectorChain,
  options: SelectorResolutionOptions,
  matcher: typeof collectMatches,
): AstSelectorChainResolutionDomain {
  const requireRect = options.requireRect ?? false;
  const requireUnique = options.requireUnique ?? true;
  const diagnostics: SelectorDiagnostics[] = [];
  let firstMatch: AstSelectorChainMatchList | null = null;
  for (const [i, selector] of chain.selectors.entries()) {
    const candidates = matcher(nodes, selector, options.platform, requireRect);
    const count = candidates.length;
    diagnostics.push({ selector: selector.raw, matches: count });
    const firstNode = candidates[0];
    if (!firstNode) continue;
    firstMatch ??= { selector, selectorIndex: i, matchedNodes: candidates };
    const answersOneText = options.acceptSharedText && sharedReadableText(candidates) !== undefined;
    if (requireUnique && count !== 1 && !answersOneText) {
      const winner = options.disambiguateAmbiguous && disambiguateMatches(nodes, candidates);
      if (!winner) continue;
      return {
        matchedNodes: candidates,
        firstMatch,
        resolution: {
          node: winner.node,
          selector,
          selectorIndex: i,
          matches: count,
          diagnostics,
          disambiguation: {
            matchCount: count,
            tiebreak: winner.tiebreak,
            alternatives: candidates.filter((candidate) => candidate !== winner.node),
          },
        },
      };
    }
    return {
      matchedNodes: candidates,
      firstMatch,
      resolution: {
        node: firstNode,
        selector,
        selectorIndex: i,
        matches: count,
        diagnostics,
      },
    };
  }
  return { resolution: null, matchedNodes: firstMatch?.matchedNodes ?? [], firstMatch };
}

export function resolveSelectorChain(
  nodes: SnapshotState['nodes'],
  chain: SelectorChain,
  options: SelectorResolutionOptions,
): AstSelectorResolution | null {
  return resolveSelectorChainDomain(nodes, chain, options).resolution;
}

/** The parser-side twin of the façade's `SelectorChainMatchList`. */
export type AstSelectorChainMatchList = {
  selector: Selector;
  selectorIndex: number;
  matchedNodes: SnapshotNode[];
};

/**
 * Every node the winning chain alternative matches, in snapshot order, plus
 * that alternative and its index; `null` when no alternative matches.
 *
 * The first alternative with at least one match wins, regardless of
 * uniqueness and disambiguation:
 * several matches are reported, never refused or narrowed to one. That is NOT
 * always what `resolveSelectorChain` names: under its default
 * `requireUnique: true` it skips an ambiguous alternative and resolves from a
 * later one, so the indices agree when it passes `requireUnique: false`, when
 * the first matching alternative is unique, or when `disambiguateAmbiguous:
 * true` resolves that alternative in place (see `firstMatch` vs `matchedNodes`
 * above). Published through `agent-device/selectors` (#3180) so a consumer
 * applies its OWN strictness to the same matched-node domain the daemon
 * resolves against, instead of reimplementing term matching.
 */
export function listSelectorChainMatches(
  nodes: SnapshotState['nodes'],
  chain: SelectorChain,
  options: SelectorMatchOptions,
): AstSelectorChainMatchList | null {
  const requireRect = options.requireRect ?? false;
  for (const [i, selector] of chain.selectors.entries()) {
    const matchedNodes = collectMatches(nodes, selector, options.platform, requireRect);
    if (matchedNodes.length > 0) return { selector, selectorIndex: i, matchedNodes };
  }
  if (options.platform !== 'ios') return null;
  for (const [i, selector] of chain.selectors.entries()) {
    const matchedNodes = collectDescendantLabelMatches(
      nodes,
      selector,
      options.platform,
      requireRect,
    );
    if (matchedNodes.length > 0) return { selector, selectorIndex: i, matchedNodes };
  }
  return null;
}

const SELECTOR_NO_MATCH_HINT =
  'Selector text/label values match exactly (quote multi-word values: text="Sign in"). Run snapshot -i to see current elements and refs, or use find text "<text>" list for contains matching.';

const SELECTOR_NOT_UNIQUE_HINT =
  'Add more terms to disambiguate (e.g. role=button text="Sign in") or use an @ref from snapshot -i; find text "<text>" list shows the candidates.';

export const STALE_REF_HINT =
  'Snapshot refs expire when the UI changes. Run snapshot -i and retry with a fresh @ref.';

export function selectorFailureHint(diagnostics: SelectorDiagnostics[]): string {
  return diagnostics.some((entry) => entry.matches > 1)
    ? SELECTOR_NOT_UNIQUE_HINT
    : SELECTOR_NO_MATCH_HINT;
}

export function formatSelectorFailure(
  expression: string,
  diagnostics: SelectorDiagnostics[],
  options: { unique?: boolean },
): string {
  if (diagnostics.length === 0) {
    return `Selector did not match: ${expression}`;
  }
  const summary = diagnostics.map((entry) => `${entry.selector} -> ${entry.matches}`).join(', ');
  return (options.unique ?? true)
    ? `Selector did not resolve uniquely (${summary})`
    : `Selector did not match (${summary})`;
}

type DisambiguationState = {
  best: SnapshotNode;
  bestVisible: boolean;
  tie: boolean;
};

const MAX_DESCENDANT_LABEL_DEPTH = 4;
const DESCENDANT_LABEL_TARGET_ROLES = new Set(['cell', 'button']);

function collectMatches(
  nodes: SnapshotState['nodes'],
  selector: Selector,
  platform: Platform | PublicPlatform,
  requireRect: boolean,
): SnapshotNode[] {
  return nodes.filter((node) => {
    if (requireRect && !node.rect) return false;
    return matchesSelector(node, selector, platform);
  });
}

function collectDescendantLabelMatches(
  nodes: SnapshotState['nodes'],
  selector: Selector,
  platform: Platform | PublicPlatform,
  requireRect: boolean,
): SnapshotNode[] {
  const descendantLabels = resolveDescendantLabelContext(nodes, selector);
  if (!descendantLabels) return [];
  return nodes.filter((node) => {
    if (requireRect && !node.rect) return false;
    if (node.label?.trim()) return false;
    if (!matchesSelector(node, descendantLabels.selectorWithoutLabel, platform)) return false;
    const derived =
      descendantLabels.titleLabels.get(node.index) ?? descendantLabels.buttonLabels.get(node.index);
    return derived !== undefined && normalizeText(derived) === descendantLabels.normalizedLabel;
  });
}

function resolveDescendantLabelContext(
  nodes: SnapshotState['nodes'],
  selector: Selector,
): {
  selectorWithoutLabel: Selector;
  normalizedLabel: string;
  titleLabels: Map<number, string>;
  buttonLabels: Map<number, string>;
} | null {
  const roleTerm = selector.terms.find((term) => term.key === 'role');
  const labelTerms = selector.terms.filter((term) => term.key === 'label');
  if (!roleTerm || labelTerms.length !== 1) return null;
  const targetRole = normalizeText(String(roleTerm.value));
  if (!DESCENDANT_LABEL_TARGET_ROLES.has(targetRole)) return null;
  const normalizedLabel = normalizeText(String(labelTerms[0]!.value));
  if (!normalizedLabel) return null;

  const byIndex = new Map<number, SnapshotNode>();
  for (const node of nodes) {
    byIndex.set(node.index, node);
  }
  const titleLabels = new Map<number, string>();
  const buttonLabels = new Map<number, string>();
  for (const node of nodes) {
    const label = node.label?.trim();
    if (!label) continue;
    const roleKind = classifyDescendantLabelSource(node, targetRole);
    if (!roleKind) continue;
    let ancestorIndex = node.parentIndex;
    for (let distance = 1; distance <= MAX_DESCENDANT_LABEL_DEPTH; distance += 1) {
      if (ancestorIndex === undefined) break;
      const ancestor = byIndex.get(ancestorIndex);
      if (!ancestor) break;
      if (ancestor.editable === true) break;
      if (hasRole(ancestor, targetRole)) {
        if (!ancestor.label?.trim()) {
          const targetMap = roleKind === 'title' ? titleLabels : buttonLabels;
          if (!targetMap.has(ancestor.index)) {
            targetMap.set(ancestor.index, label);
          }
        }
        break;
      }
      ancestorIndex = ancestor.parentIndex;
    }
  }
  return {
    selectorWithoutLabel: {
      ...selector,
      terms: selector.terms.filter((term) => term.key !== 'label'),
    },
    normalizedLabel,
    titleLabels,
    buttonLabels,
  };
}

function classifyDescendantLabelSource(
  node: SnapshotNode,
  targetRole: string,
): 'title' | 'button' | null {
  if (isIosRowTitleCandidate(node)) return 'title';
  if (targetRole === 'cell' && hasRole(node, 'button')) return 'button';
  return null;
}

function hasRole(node: SnapshotNode, role: string): boolean {
  return roleSpellingsOfNode(node).some((spelling) => normalizeText(spelling) === role);
}

function disambiguateMatches(
  nodes: SnapshotState['nodes'],
  candidates: readonly SnapshotNode[],
): { node: SnapshotNode; tiebreak: DisambiguationTiebreak } | null {
  const isVisible = createSnapshotVisibility(nodes).isVisibleOnScreen;
  const best = candidates[0]!;
  const state: DisambiguationState = { best, bestVisible: isVisible(best), tie: false };
  for (let i = 1; i < candidates.length; i += 1) {
    accumulateDisambiguationCandidate(state, candidates[i]!, isVisible);
  }
  if (state.tie) return null;
  const tiebreak = findDecidingTiebreak(candidates, state.best, isVisible);
  return tiebreak ? { node: state.best, tiebreak } : null;
}

// A closed drawer or off-viewport carousel keeps its items in the tree at
// out-of-bounds rects; picking one silently taps coordinates that cannot land.
// Prefer candidates visible on screen before the deepest-then-smallest
// tiebreak (visibility is evaluated only once matches are ambiguous, so
// unique resolutions never pay for viewport inference).
function accumulateDisambiguationCandidate(
  state: DisambiguationState,
  node: SnapshotNode,
  isVisible: (node: SnapshotNode) => boolean,
): void {
  const nodeVisible = isVisible(node);
  if (nodeVisible !== state.bestVisible) {
    if (nodeVisible) {
      state.best = node;
      state.bestVisible = true;
      state.tie = false;
    }
    return;
  }
  const comparison = compareDisambiguationCandidates(node, state.best);
  if (comparison.result > 0) {
    state.best = node;
    state.tie = false;
  } else if (comparison.result === 0) {
    state.tie = true;
  }
}

// Disclosure only (winner vs strongest challenger); never picks the winner.
function findDecidingTiebreak(
  candidates: readonly SnapshotNode[],
  winner: SnapshotNode,
  isVisible: (node: SnapshotNode) => boolean,
): DisambiguationTiebreak | null {
  let runnerUp: SnapshotNode | null = null;
  for (const candidate of candidates) {
    if (candidate === winner) continue;
    if (!runnerUp || compareCandidatesWithVisibility(candidate, runnerUp, isVisible).result > 0) {
      runnerUp = candidate;
    }
  }
  return runnerUp ? compareCandidatesWithVisibility(winner, runnerUp, isVisible).criterion : null;
}

function compareCandidatesWithVisibility(
  a: SnapshotNode,
  b: SnapshotNode,
  isVisible: (node: SnapshotNode) => boolean,
): DisambiguationComparison {
  const visibleA = isVisible(a);
  const visibleB = isVisible(b);
  if (visibleA !== visibleB) {
    return { result: visibleA ? 1 : -1, criterion: 'visible' };
  }
  return compareDisambiguationCandidates(a, b);
}

type DisambiguationComparison = {
  result: number;
  /** The criterion that decided this pairwise comparison; null only on an exact tie. */
  criterion: DisambiguationTiebreak | null;
};

function compareDisambiguationCandidates(
  a: SnapshotNode,
  b: SnapshotNode,
): DisambiguationComparison {
  const depthA = a.depth ?? 0;
  const depthB = b.depth ?? 0;
  if (depthA !== depthB) return { result: depthA > depthB ? 1 : -1, criterion: 'deepest' };
  const areaA = areaOfNode(a);
  const areaB = areaOfNode(b);
  if (areaA !== areaB) return { result: areaA < areaB ? 1 : -1, criterion: 'smallest-area' };
  return { result: 0, criterion: null };
}

function areaOfNode(node: SnapshotNode): number {
  return node.rect ? node.rect.width * node.rect.height : Number.POSITIVE_INFINITY;
}
