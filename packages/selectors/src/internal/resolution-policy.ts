import type { SelectorResolutionOptions } from './public-resolution-types.ts';

/**
 * The per-caller selector-resolution policy matrix (#1630): every native
 * consumer of "resolve a selector against the screen" declares its ambiguity
 * contract here instead of passing `requireUnique`/`disambiguateAmbiguous`
 * literals at the call site. The engine stays policy-neutral; which row a
 * caller consumes IS the caller's documented contract, and changing a row is
 * a reviewable one-line policy change instead of a multi-file literal hunt.
 *
 * Ambiguity kinds:
 * - `disambiguate` — unique match required, but the engine's visible→deepest→
 *   smallest-area tiebreak may pick a winner from an ambiguous set (touch and fill replay).
 * - `same-text` — several matches resolve to the first one only when they all show one
 *   complete, non-empty text (`get text`, `is text`, and their replay).
 * - `fail-closed` — unique match required, ties reject (by design: `is`
 *   predicates and `get attrs` must never guess). A set that is one control
 *   reported through its own accessibility wrapper is not a tie and nothing
 *   guesses when it resolves to the control; the pipeline applies that
 *   structural collapse after this door refuses (#2498).
 * - `first-match` — any match count accepted, first wins (existence reads and
 *   the wait loop, where presence is the question; never a read that returns a value).
 * - `reject-candidates` — multiple matches stay visible to the caller, which
 *   either proves structural equivalence (acting targets) or rejects with a
 *   candidate list (#1625's mutating-find contract). It is not reducible to
 *   engine knobs, so `selectorResolutionKnobs` rejects it at the type level.
 *
 * Scope, deliberately narrow: this matrix declares the **ambiguity contract
 * and the rect requirement**, and nothing else. Both are consumed by
 * `resolveSelectorChainWithPolicy` — the one door native callers have, since
 * the package façade exports no knob-taking resolver — and pinned behaviorally
 * in resolution-policy-parity.test.ts, so a row that stops matching its
 * documented semantics fails a test.
 *
 * The surrounding pipeline stages — occlusion, the off-screen guard,
 * hittable-ancestor promotion, and the wait poll budget — are declared in the
 * companion structural table, `packages/selectors/src/selector-pipeline-policy.ts` (#1656),
 * whose rows each name one row of this matrix. They live there rather than
 * here because this package is deliberately blind to snapshot occlusion
 * annotations, backend visibility probes, and the wait clock: a column here
 * would be a claim nothing in this package could enforce (#1649 review).
 */

export type KnobBackedSelectorAmbiguity = Exclude<SelectorAmbiguityPolicy, 'reject-candidates'>;
export type SelectorAmbiguityPolicy =
  | 'disambiguate'
  | 'same-text'
  | 'fail-closed'
  | 'first-match'
  | 'reject-candidates';

export type SelectorResolutionPolicy = {
  ambiguity: SelectorAmbiguityPolicy;
  /** Only nodes carrying a rect participate (acting paths need a tap point). */
  requireRect: boolean;
};

export const SELECTOR_RESOLUTION_POLICIES = {
  /** Runtime interaction targets; the caller may collapse one equivalent wrapper chain. */
  act: {
    ambiguity: 'reject-candidates',
    requireRect: true,
  },
  /** The post-miss diagnosis probe deciding "no match" vs "matched but covered". */
  actCoveredDiagnosis: {
    ambiguity: 'first-match',
    requireRect: true,
  },
  /** `get text` and `is text` — the question is the text, not which element shows it. */
  readText: {
    ambiguity: 'same-text',
    requireRect: false,
  },
  /** `is` predicates other than `exists`/`absent`/`text`, and `get attrs` — ties reject, never guess. */
  readUnique: {
    ambiguity: 'fail-closed',
    requireRect: false,
  },
  /** `exists`/`absent` and `find <q> exists|wait` — presence is the question. */
  readAny: {
    ambiguity: 'first-match',
    requireRect: false,
  },
  /** `wait` — first match per poll, under the wait budget. */
  wait: {
    ambiguity: 'first-match',
    requireRect: false,
  },
  /** Mutating `find` (#1625): candidates reject unless explicitly narrowed. */
  findAct: {
    ambiguity: 'reject-candidates',
    requireRect: true,
  },
  /**
   * `find <q> get text|attrs` (#4685): the same ambiguity contract as `findAct`, but a read needs
   * no tap point, so a node without a rect or ref (web static text) is still a candidate.
   */
  findRead: {
    ambiguity: 'reject-candidates',
    requireRect: false,
  },
  /**
   * `find <q> list` — the inspection surface: every match is the ANSWER, so the
   * candidate set stays whole and nothing needs a tap point.
   */
  readList: {
    ambiguity: 'reject-candidates',
    requireRect: false,
  },
  /** `screenshot --crop-on` — crops the capture to the resolved node's frame. */
  cropTarget: {
    ambiguity: 'fail-closed',
    requireRect: true,
  },
} as const satisfies Record<string, SelectorResolutionPolicy>;

/**
 * The engine knobs a knob-backed policy row stands for, and the only place in
 * the repo that names `requireUnique`/`disambiguateAmbiguous` (#1630): the
 * façade exports no resolver that accepts them, so a caller cannot restate an
 * ambiguity contract as knobs even by accident. `reject-candidates` rows are
 * rejected at the type level — that contract is enforced by caller
 * classification, not by these knobs.
 */
export function selectorResolutionKnobs(
  policy: SelectorResolutionPolicy & { ambiguity: KnobBackedSelectorAmbiguity },
): Pick<
  SelectorResolutionOptions,
  'requireRect' | 'requireUnique' | 'disambiguateAmbiguous' | 'acceptSharedText'
> {
  if (policy.ambiguity === 'first-match') {
    return { requireRect: policy.requireRect, requireUnique: false };
  }
  return {
    requireRect: policy.requireRect,
    requireUnique: true,
    disambiguateAmbiguous: policy.ambiguity === 'disambiguate',
    acceptSharedText: policy.ambiguity === 'same-text',
  };
}
