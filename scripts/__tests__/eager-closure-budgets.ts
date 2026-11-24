// Per-entry eager-closure budgets -- the ADR-0019 loading-shape probe (#1739, #1960).
//
// ADR 0019 §1, implementation laziness, requires platform-package façades to stay
// implementation-lazy and says a startup-time threshold alone does not preserve the loading
// shape (`docs/adr/0019-request-bound-platform-runtime.md`). The AST walker in
// `@agent-device/test-kit` counts the repo modules that importing an
// entry evaluates; this module says what count each entry may have. R13 governs import
// DIRECTION (may this file reach that one at all), never evaluation WEIGHT.
//
// Entries are every package entry surface `facadeEntryFiles` discovers plus the hand-listed hubs
// below. Each falls under one rule, chosen by its category, which is derived from its path:
//
// - `platform-facade` (`packages/platform-<family>/src/index.ts`): EXACT. It evaluates one
//   module, itself -- metadata inline, contract imports type-only, every implementation behind a
//   function-scoped `await import`. A single static value import destroys the property.
// - Every other entry that exists at the merge-base with origin/main: NO GROWTH. Its closure may
//   not be larger than the closure of the same file (renames followed) in the committed
//   merge-base tree, read through `committed-source-tree.ts`. Shrinking needs no edit: there is
//   no number to keep in step, and the next merge-base keeps the gain. Module COUNT growth is
//   tolerated for exactly one shape -- a pure SPLIT -- by the rule in `closure-growth-rule.ts`
//   (#2469, ADR 0027). The hard ADR-0019 checks (façade exactness, platform implementation never
//   eager) stay count- and pattern-based and are untouched.
// - An entry absent at the merge-base: a per-category CEILING (`NEW_ENTRY_CEILINGS`). At or
//   under it, nothing to write. Over it, one `APPROVED_OVER_CEILING` row naming the issue, the
//   reason, and an owner; the row records no number, and the merge-base carries the entry from
//   the next PR on. A row is stale once nothing can read it -- the entry is gone, the merge-base
//   now carries it, or its closure fits the ceiling -- and a stale row fails, EXCEPT where the
//   merge-base is the head itself and no row is readable at all (`staleApprovalRows`).
//
// Independent of size, a façade entry's closure must never reach a concrete platform
// implementation (`PLATFORM_IMPLEMENTATION_PATTERNS`) before discovery or binding selects an
// owner -- the ADR-0019 property itself, and the reason the exceptions below are named.

import path from 'node:path';
import { facadeEntryFiles } from '../layering/package-boundaries.ts';
import { classifyGrowth, type ClosureGrowthEvidence } from './closure-growth-rule.ts';

export type EntryCategory =
  | 'platform-facade'
  | 'vocabulary-facade'
  | 'domain-facade'
  | 'mechanics-surface';

export type EagerClosureEntry = {
  /** Stable label for test names and failure messages -- the entry's repo-relative path. */
  id: string;
  /** Repo-root-relative path to the module a consumer imports. */
  entryFile: string;
  /**
   * 'facade' entries are the package entry surfaces `facadeEntryFiles` discovers. 'hub' entries
   * are hand-designated, high-fan-in modules that value-import an entry surface for only a slice
   * of it (ADR-0019's other named case, the shape #1969 fixed at five sites). Nothing enumerates
   * "every hub" the way a manifest enumerates every entry surface, so membership is reviewed.
   */
  kind: 'facade' | 'hub';
  category: EntryCategory;
  /**
   * When true, the closure must not evaluate any concrete platform implementation
   * (`PLATFORM_IMPLEMENTATION_PATTERNS`) OTHER than the entry file itself -- ADR-0019's rule that
   * implementation must not load before discovery/binding selects an owner. The self-exclusion is
   * what makes this meaningful for the platform packages: `packages/platform-apple/src/index.ts`
   * necessarily matches the pattern, so a naive check could only ever be vacuously false there;
   * excluding just the entry turns the assertion into "this façade evaluates none of its own
   * mechanics", which is the actual ADR-0019 property.
   *
   * Every package entry surface sets this true except the runner mechanics and named Apple
   * domain/mechanics facet entries (see the exceptions below), whose closure IS the implementation
   * intentionally exposed through that subpath.
   * Hub rows set it false -- a hub is a CONSUMER of façades, not neutral vocabulary, and three of
   * them legitimately hold R13-permitted static platform-package seams.
   */
  denyPlatformImplementations: boolean;
};

/**
 * A concrete platform implementation lives in a private `@agent-device/platform-<family>`
 * workspace package, or in the Apple-family runner engine package `@agent-device/apple-runner`. The retired `src/platforms/<family>/` spelling remains matched so a
 * reintroduced legacy path cannot launder an eager edge past this guard.
 */
export const PLATFORM_IMPLEMENTATION_PATTERNS: RegExp[] = [
  /[/\\]platforms[/\\](apple|android|harmonyos|vega|linux|web)[/\\]/,
  /[/\\]packages[/\\]platform-(apple|android|harmonyos|vega|linux|web)[/\\]/,
  /[/\\]packages[/\\]apple-runner[/\\]/,
];

/**
 * Every workspace-package entry surface, delegated to the single owner of that question in
 * `scripts/layering/package-boundaries.ts`.
 *
 * Re-exported rather than reimplemented. The first version of this gate carried its own
 * one-level `readdir` of each package's `src/facades`, which disagreed with R11's recursive,
 * manifest-first discovery in two ways at once: it missed nested façade files, and it missed
 * every package that publishes its entry surface straight from the manifest -- including all six
 * `packages/platform-<family>/src/index.ts` façades, the exact subject of the ADR-0019 rule this
 * gate exists to enforce. Two discovery implementations is one more than the number that can be
 * correct, so there is now one.
 */
export function discoverFacadeEntryFiles(repoRoot: string): string[] {
  return facadeEntryFiles(repoRoot);
}

/**
 * Designated hubs: entry points whose closure the whole suite, every CLI run, or every daemon start
 * pays for. `src/platform-runtime.ts` is the ADR-0019 composition root, the one production module
 * allowed to value-import a concrete platform package; its no-growth rule is also the assertion
 * that composing the registry stays metadata-eager.
 */
export const HUB_ENTRY_FILES: readonly string[] = [
  'src/cli.ts',
  'src/daemon.ts',
  'src/platform-runtime.ts',
  'src/core/interactors/register-builtins.ts',
  'packages/daemon/src/sessions/session-teardown.ts',
];

/** A platform façade evaluates exactly this many modules: itself. */
export const PLATFORM_FACADE_CLOSURE = 1;

/**
 * Ceilings for entries that do not exist at the merge-base, per category.
 * Provisional: per-category p75 at e624ef9d3f (2026-09-02); Day-0 maintainer decision pending.
 */
export const NEW_ENTRY_CEILINGS: Readonly<Record<EntryCategory, number>> = Object.freeze({
  'platform-facade': 1,
  'vocabulary-facade': 4,
  'domain-facade': 20,
  'mechanics-surface': 71,
});

/**
 * First-introduced entries allowed over their category ceiling, keyed by repo-relative entry
 * path. No measured value: the merge-base carries the entry from the next PR on.
 */
export const APPROVED_OVER_CEILING: Readonly<
  Record<string, { issue: string; reason: string; owner: string }>
> = Object.freeze({});

/**
 * Modules a maintainer approved as additions to the closures of entries that exist at the merge-base:
 * each is excused from those entries' no-growth count, and only that module is. One row per module,
 * naming the issue, the reason and the owner who approved it. A row whose module is gone fails.
 */
export const APPROVED_CLOSURE_ADDITIONS: readonly Readonly<{
  module: string;
  issue: string;
  reason: string;
  owner: string;
}>[] = Object.freeze([
  {
    module: 'packages/host-kit/src/runtime-slots.ts',
    issue: '#3752',
    reason:
      'The one owner of per-runtime async-local state: the store, its standalone fallback and its disposal, so Apple, request-cancel and the root declare only slot keys instead of each keeping a copy.',
    owner: 'thymikee',
  },
  {
    module: 'packages/daemon-contracts/src/daemon-startup-phases.ts',
    issue: '#3782',
    reason:
      'The startup phase vocabulary and launch-channel message owner the #3791 review asked for. The daemon entry reports its earliest `modules-loaded` phase at module load, so the owner must be eager there; the entry pays for the message it sends first.',
    owner: 'thymikee',
  },
  {
    module: 'packages/contracts/src/snapshot-private-evidence.ts',
    issue: '#3881',
    reason:
      'The iOS snapshot presenter attaches the text-input geometry it measured before projection to the nodes it publishes, so the tap probe can skip on fresh evidence. The owner of capture-private evidence is one WeakMap and its accessors, imported through its own subpath.',
    owner: 'thymikee',
  },
  {
    module: 'packages/contracts/src/snapshot-producers.ts',
    issue: '#4309',
    reason:
      'The registry and identity stamp are the provenance contract every capture path already evaluates; this is the module boundary only (#4309, #4205). Measured: +1 module and +5 to +9 top-level statements per closure that reaches snapshot-model.',
    owner: 'thymikee',
  },
  {
    module: 'packages/command-surface/src/system/lock-screen.ts',
    issue: '#4798',
    reason:
      'The lock-screen command facet. The system family keeps one module per command (command-output-schemas-system.test.ts), so a new command is a new module in every entry that composes the family. Measured: +1 module and +15 top-level statements for the client, CLI and command-surface entries.',
    owner: 'pending maintainer approval',
  },
  {
    module: 'packages/host-kit/src/internal/exec-redact.ts',
    issue: '#5042',
    reason:
      'The argv redaction and stream-scrubbing owner, split out of exec.ts so the spawn adapter fits the 1000-line cap again (#5042 review CI). exec.ts keeps every call site and its import surface; the module is pure and adds no edge exec.ts did not have. Measured: +1 module per closure that reaches exec.ts.',
    owner: 'thymikee',
  },
  {
    module: 'packages/host-kit/src/internal/exec-which.ts',
    issue: '#5042',
    reason:
      'The executable-resolution owner (which/lookup/override paths), split out of exec.ts in the same pass; sync call sites keep it eager by necessity, and it is pure over fs/path. Measured: +1 module per closure that reaches exec.ts.',
    owner: 'thymikee',
  },
]);

/** The category is a function of the path, never a hand-written column. */
export function entryCategoryOf(entryFile: string): EntryCategory {
  if (/^packages\/platform-[^/]+\/src\/index\.ts$/.test(entryFile)) return 'platform-facade';
  if (entryFile.startsWith('packages/contracts/')) return 'vocabulary-facade';
  if (/^packages\/[^/]+\/src\//.test(entryFile)) return 'domain-facade';
  if (entryFile.startsWith('src/')) return 'mechanics-surface';
  throw new Error(`${entryFile} is neither a package entry surface nor a src/ hub`);
}

/**
 * Mechanics facets inside platform packages, and the Apple runner engine's package entry. Their
 * entry surfaces ARE platform implementation,
 * so the deny-platform assertion is meaningless for them: the whole closure is the mechanics
 * being exported. Their weight stays under the no-growth rule.
 */
const PLATFORM_MECHANICS_ENTRY_PREFIXES = [
  'packages/apple-runner/src/index.ts',
  'packages/platform-android/src/mechanics.ts',
  // The shared Android test fixtures ARE the mechanics exercised on archived device trees
  // (#3517); like the mechanics facet, their closure is the implementation they export.
  'packages/platform-android/src/snapshot-capture.fixtures.ts',
  'packages/platform-android/src/ui-hierarchy.fixtures.ts',
] as const;

const APPLE_DOMAIN_MECHANICS_ENTRY_FILES: ReadonlySet<string> = new Set([
  'packages/platform-apple/src/app-lifecycle-facade.ts',
  'packages/platform-apple/src/app-resolution-facade.ts',
  'packages/platform-apple/src/debug-symbols-facade.ts',
  'packages/platform-apple/src/doctor-facade.ts',
  'packages/platform-apple/src/install-artifact-facade.ts',
  'packages/platform-apple/src/macos-facade.ts',
  'packages/platform-apple/src/perf-facade.ts',
  'packages/platform-apple/src/physical-device-facade.ts',
  'packages/platform-apple/src/runner-operations-facade.ts',
  'packages/platform-apple/src/runner-owner-facade.ts',
  'packages/platform-apple/src/simctl-facade.ts',
  'packages/platform-apple/src/simulator-facade.ts',
  'packages/platform-apple/src/tool-provider-facade.ts',
]);

function toEntry(entryFile: string, kind: 'facade' | 'hub'): EagerClosureEntry {
  return {
    id: entryFile,
    entryFile,
    kind,
    category: entryCategoryOf(entryFile),
    denyPlatformImplementations:
      kind === 'facade' &&
      !PLATFORM_MECHANICS_ENTRY_PREFIXES.some((prefix) =>
        prefix.endsWith('/') ? entryFile.startsWith(prefix) : entryFile === prefix,
      ) &&
      !APPLE_DOMAIN_MECHANICS_ENTRY_FILES.has(entryFile),
  };
}

/** Every entry the gate measures: the discovered façades, then the hubs. */
export function eagerClosureEntries(repoRoot: string): EagerClosureEntry[] {
  return [
    ...discoverFacadeEntryFiles(repoRoot).map((file) => toEntry(file, 'facade')),
    ...HUB_ENTRY_FILES.map((file) => toEntry(file, 'hub')),
  ];
}

/**
 * What one entry's no-growth verdict reads, and the verdict itself, live in
 * `closure-growth-rule.ts` (#2469); this module applies them and owns everything else.
 */

/** The ceiling verdict for a first-introduced entry: `null` when it fits or is approved. */
export function classifyNewEntry(
  id: string,
  category: EntryCategory,
  head: number,
  approved: boolean,
): string | null {
  const ceiling = NEW_ENTRY_CEILINGS[category];
  if (head <= ceiling || approved) return null;
  return (
    `${id} is a new ${category} entry evaluating ${head} modules on import, over the ` +
    `${category} ceiling of ${ceiling}. Make its heavy edges lazy, or add an ` +
    'APPROVED_OVER_CEILING row naming the issue, the reason, and an owner.'
  );
}

/**
 * The `APPROVED_OVER_CEILING` rows that can no longer change any verdict, so their removal is the
 * only thing left to do with them: the entry is gone, the merge-base now carries it, or its
 * closure fits the ceiling after all.
 *
 * The verdict is only readable from a commit that carries work of its own. When the merge-base IS
 * the head -- a push to `main`, or any commit `main` already carries -- nothing is
 * first-introduced by construction, so EVERY row reads as stale whatever its real state. The
 * approving PR's own merge commit is exactly that shape, so judging staleness there made each
 * approval a guaranteed red `main` one commit after it landed (#2329, run 34099687663): the row
 * is required to merge the PR, and the merge that follows it is the run that calls the row dead.
 * Deferring to the next branch loses no enforcement -- a row that outlives its PR is reported
 * there, on the first commit whose merge-base could have read it.
 */
export function staleApprovalRows(
  approvals: readonly string[],
  introduced: ReadonlyMap<string, { category: EntryCategory; closureSize: number }>,
  mergeBaseIsHead: boolean,
): string[] {
  if (mergeBaseIsHead) return [];
  return approvals.filter((id) => {
    const entry = introduced.get(id);
    return entry === undefined || entry.closureSize <= NEW_ENTRY_CEILINGS[entry.category];
  });
}

/**
 * Failure-output caps. A violation has to fit in a terminal to be read: `src/cli.ts` evaluates
 * 363 modules, and one eagerly-imported platform subtree can pull in hundreds, so both
 * diagnostics below print a few owning edges with a couple of representative routes each and
 * count what they left out, rather than emitting a chain per module.
 */
const REPORTED_EDGES = 4;
const REPORTED_ROUTES_PER_EDGE = 2;

/**
 * The entry's own direct import that `file` came in through -- walk the discovery chain back up
 * until the next step would be the entry itself.
 *
 * This is the unit both diagnostics group by, because it is the unit a reader can act on: the
 * fix for "too much evaluates" is almost always to change one of the entry's own imports.
 */
function owningEdgeOf(
  graph: ReadonlyMap<string, string | null>,
  entryPath: string,
  file: string,
): string | null {
  let current = file;
  for (let hops = 0; hops < 64; hops += 1) {
    const parent = graph.get(current);
    if (parent === undefined || parent === null) return null;
    if (parent === entryPath) return current;
    current = parent;
  }
  return null;
}

/** `files` bucketed by the entry's direct import they arrived through, heaviest bucket first. */
function groupByOwningEdge(
  graph: ReadonlyMap<string, string | null>,
  entryPath: string,
  files: readonly string[],
): { edge: string; members: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const edge = owningEdgeOf(graph, entryPath, file) ?? file;
    const members = groups.get(edge);
    if (members) members.push(file);
    else groups.set(edge, [file]);
  }
  return [...groups]
    .map(([edge, members]) => ({ edge, members }))
    .sort((left, right) => right.members.length - left.members.length);
}

/** Deepest routes first: a leaf names the far end of the chain, not just the edge again. */
function representativeRoutes(
  graph: ReadonlyMap<string, string | null>,
  members: readonly string[],
  repoRoot: string,
): string[] {
  return [...members]
    .sort((left, right) => chainLength(graph, right) - chainLength(graph, left))
    .slice(0, REPORTED_ROUTES_PER_EDGE)
    .map((file) => `    ${formatImportChain(graph, file, repoRoot)}`);
}

/**
 * Shared bounded rendering for both diagnostics: the top `REPORTED_EDGES` owning edges, each with
 * up to `REPORTED_ROUTES_PER_EDGE` representative routes, plus an explicit count of everything
 * omitted so a truncated report never reads as a complete one.
 */
function renderOwningEdges(
  graph: ReadonlyMap<string, string | null>,
  repoRoot: string,
  groups: readonly { edge: string; members: string[] }[],
  noun: string,
): string {
  const shown = groups.slice(0, REPORTED_EDGES);
  const sections = shown.map(({ edge, members }) => {
    const routes = representativeRoutes(graph, members, repoRoot);
    const hiddenRoutes = members.length - routes.length;
    const more = hiddenRoutes > 0 ? `\n    (+${hiddenRoutes} more ${noun} under this edge)` : '';
    return (
      `  ${path.relative(repoRoot, edge)} -- ${members.length} ${noun} under this edge:\n` +
      `${routes.join('\n')}${more}`
    );
  });
  const hiddenGroups = groups.slice(REPORTED_EDGES);
  const hiddenMembers = hiddenGroups.reduce((total, group) => total + group.members.length, 0);
  const tail =
    hiddenGroups.length > 0
      ? `\n  (+${hiddenGroups.length} more owning edge(s), ${hiddenMembers} ${noun})`
      : '';
  return `${sections.join('\n')}${tail}`;
}

/**
 * A bounded account of WHERE an entry's evaluated modules come from: its heaviest direct imports,
 * each with a couple of representative routes into what they pull in.
 *
 * What it shows: the entry's direct edges ranked by how many modules enter the closure THROUGH
 * THEM -- attribution by shortest import route, since the walk is breadth-first -- capped, with
 * the omitted counts stated. When a regression is a new import on the entry itself, which is the
 * common case, that edge is new and everything under it is attributed to it, so it sorts to the
 * top and the offending route is the first thing printed.
 *
 * This is the diagnostic for an entry with no merge-base closure to diff against;
 * `describeClosureGrowth` names the exact delta for one that has it.
 */
export function describeClosurePressure(
  graph: ReadonlyMap<string, string | null>,
  entryPath: string,
  repoRoot: string,
): string {
  const evaluated = [...graph.keys()].filter((file) => file !== entryPath);
  if (evaluated.length === 0) return '  (no eager edges: this entry evaluates only itself)';
  return renderOwningEdges(
    graph,
    repoRoot,
    groupByOwningEdge(graph, entryPath, evaluated),
    'module(s)',
  );
}

/** How many of `added` a growth diagnostic names individually before it just counts the rest. */
const REPORTED_ADDED_MODULES = 10;

/** Head-closure files absent from the merge-base closure -- what actually grew, entry excluded. */
export function addedModules(
  graph: ReadonlyMap<string, string | null>,
  baseClosure: ReadonlySet<string>,
  entryPath: string,
): string[] {
  return [...graph.keys()].filter((file) => file !== entryPath && !baseClosure.has(file));
}

/**
 * Every newly evaluated module against the merge-base (bounded to `REPORTED_ADDED_MODULES`), each
 * with the shortest static import route from the entry down to it.
 *
 * #2423's review is why this names more than one module: the previous version of this diagnostic
 * printed only the FIRST added module, which hid the pattern when the real growth was one small
 * new module reached from several places. A reader saw one chain, read it as "this one edge
 * should be lazy", and proposed a dynamic import for what was actually a shared constant -- five
 * times, across five separate CI failures, because nothing in any one entry's message showed that
 * the "new" modules were mostly the same one. Listing every added module (still bounded) lets a
 * reader see that shape from a single failure.
 */
export function describeClosureGrowth(
  graph: ReadonlyMap<string, string | null>,
  baseClosure: ReadonlySet<string>,
  entryPath: string,
  repoRoot: string,
): string {
  const added = addedModules(graph, baseClosure, entryPath);
  if (added.length === 0) return '  (no module is new against the merge-base)';
  const shown = added.slice(0, REPORTED_ADDED_MODULES);
  const lines = shown.map((file) => `  ${formatImportChainArrow(graph, file, repoRoot)}`);
  const hidden = added.length - shown.length;
  const more = hidden > 0 ? `\n  (+${hidden} more newly evaluated module(s))` : '';
  return `${lines.join('\n')}${more}`;
}

/**
 * The same bounded shape for the platform-implementation assertion.
 *
 * One eagerly imported platform subtree drags in hundreds of implementation modules, so listing
 * every offender with its own full chain buries the single import that caused all of them. This
 * groups the offenders by the entry's own import they arrived through -- which is the edge to
 * make lazy -- and caps the output the same way (#1965 review).
 */
export function describePlatformOffenders(
  graph: ReadonlyMap<string, string | null>,
  entryPath: string,
  repoRoot: string,
  offenders: readonly string[],
): string {
  if (offenders.length === 0) return '';
  return renderOwningEdges(
    graph,
    repoRoot,
    groupByOwningEdge(graph, entryPath, offenders),
    'platform implementation module(s)',
  );
}

/**
 * The hops from a closure's entry down to `target`, repo-relative, shallowest first.
 *
 * #1960 asks a violation to "name the offending edge chain". A sorted set of evaluated files names
 * the destination but not the route, which leaves the reader to rediscover by hand which import
 * actually pulled it in. `eagerClosureGraphOf` records each file's discoverer, so the route is
 * just a walk back up, and because that walk is breadth-first the route is the shortest one.
 */
function chainTo(
  graph: ReadonlyMap<string, string | null>,
  target: string,
  repoRoot: string,
): string[] {
  const chain: string[] = [];
  for (let at: string | null | undefined = target; at != null; at = graph.get(at)) {
    chain.push(path.relative(repoRoot, at));
    if (chain.length > 64) break; // defensive: a cycle would otherwise spin here
  }
  return chain.reverse();
}

/** The import chain from a closure's entry down to `target`, rendered one edge per line. */
function formatImportChain(
  graph: ReadonlyMap<string, string | null>,
  target: string,
  repoRoot: string,
): string {
  return chainTo(graph, target, repoRoot).join('\n      -> ');
}

/**
 * The same route as `formatImportChain`, arrow-joined on one line -- compact enough to list
 * several of them (`describeClosureGrowth`) without the multi-line chain format burying the list
 * itself under indentation.
 */
function formatImportChainArrow(
  graph: ReadonlyMap<string, string | null>,
  target: string,
  repoRoot: string,
): string {
  return chainTo(graph, target, repoRoot).join(' → ');
}

/** How many hops from the entry down to `target`, bounded so a cycle cannot spin. */
function chainLength(graph: ReadonlyMap<string, string | null>, target: string): number {
  let length = 0;
  for (let at: string | null | undefined = target; at != null; at = graph.get(at)) {
    length += 1;
    if (length > 64) break;
  }
  return length;
}

/** A growing entry's contribution to the cross-entry shared-homes aggregation below. */
export type GrowthForAggregation = {
  /** The entry's label, matching `EagerClosureEntry.id`. */
  id: string;
  /** This entry's added modules (absolute paths), as `addedModules` returns them. */
  added: readonly string[];
  /** This entry's merge-base closure graph -- gives both membership and forward edges. */
  baseGraph: ReadonlyMap<string, string | null>;
  /**
   * The same evidence the per-entry NO-GROWTH test judged, so the aggregation applies the SAME
   * condition `classifyGrowth` does -- including the split tolerance. A closure that swapped one
   * module for another, shrank, or passed as a pure split has newly evaluated modules and no
   * growth -- the rule passes it, so nothing here may report it (#2471 review).
   */
  evidence: ClosureGrowthEvidence;
};

/** How many candidate homes one added-module block names before it just counts the rest. */
const MAX_SHARED_HOMES = 30;

/** How many added-module blocks the whole note prints before it just counts the rest. */
const MAX_SHARED_GROUPS = 5;

/** How many grown entries one block names before it just counts the rest. */
const MAX_GROUP_ENTRIES = 8;

/**
 * One added module with the entries that grew by it and the merge-base modules exactly those
 * entries share. Groups stay separate all the way to the message: a home common to one group's
 * entries says nothing about another group's, so unioning them would label modules as common to
 * entries that never evaluate them (#2471 review).
 */
type SharedGrowthGroup = {
  addedModule: string;
  entries: readonly GrowthForAggregation[];
  homes: readonly string[];
};

/** How many modules an entry evaluates beyond its merge-base closure; `<= 0` is not growth. */
function netGrowth(growth: GrowthForAggregation): number {
  return growth.evidence.headCount - growth.evidence.baseCount;
}

/**
 * Did the per-entry rule actually fail this growth? The aggregation may fire only where
 * `classifyGrowth` does -- equal-size swaps, shrinks, and tolerated pure splits have newly
 * evaluated modules and no violation, so they must contribute nothing (#2471 review, #2469).
 */
function grewPastTheRule(growth: GrowthForAggregation): boolean {
  return classifyGrowth(growth.id, growth.evidence) !== null;
}

/**
 * The workspace package (or the root `src/` mechanics tree) a repo-relative path lives under --
 * the scope `describeSharedGrowthHomes` searches for an existing home, since a candidate outside
 * the added module's own package is not a home the added module could plausibly move into.
 */
function packageOf(relativeFile: string): string {
  const match = /^(packages\/[^/]+)\//.exec(relativeFile);
  return match?.[1] ?? 'src';
}

/** True when nothing in `graph` records `candidate` as the direct importer of a same-package file. */
function hasNoInPackageChild(
  candidate: string,
  pkg: string,
  graph: ReadonlyMap<string, string | null>,
  repoRoot: string,
): boolean {
  for (const [child, parent] of graph) {
    if (parent === candidate && packageOf(path.relative(repoRoot, child)) === pkg) return false;
  }
  return true;
}

/**
 * Every entry the NO-GROWTH rule actually failed, indexed by each of its added modules -- one
 * entry may appear under several. Entries the per-entry rule passes are dropped here, which is
 * what keeps the aggregation from reporting a swap or a tolerated split (#2471 review, #2469).
 */
function growthsByAddedModule(
  growths: readonly GrowthForAggregation[],
): Map<string, GrowthForAggregation[]> {
  const byAddedModule = new Map<string, GrowthForAggregation[]>();
  for (const growth of growths) {
    if (!grewPastTheRule(growth)) continue;
    for (const added of growth.added) {
      const group = byAddedModule.get(added);
      if (group) group.push(growth);
      else byAddedModule.set(added, [growth]);
    }
  }
  return byAddedModule;
}

/**
 * Candidate homes with modules that have no in-package eager import of their own first --
 * a leaf module is the safer home, since adding a symbol to it cannot itself grow anyone else's
 * closure -- then alphabetically by repo-relative path.
 */
function sortHomesLeavesFirst(
  homes: readonly string[],
  pkg: string,
  graph: ReadonlyMap<string, string | null>,
  repoRoot: string,
): string[] {
  return [...homes].sort((left, right) => {
    const leftLeaf = hasNoInPackageChild(left, pkg, graph, repoRoot);
    const rightLeaf = hasNoInPackageChild(right, pkg, graph, repoRoot);
    if (leftLeaf !== rightLeaf) return leftLeaf ? -1 : 1;
    return path.relative(repoRoot, left).localeCompare(path.relative(repoRoot, right));
  });
}

/**
 * The merge-base modules every entry in `group` already evaluates, scoped to the added module's
 * own package -- the candidate homes a shared symbol could plausibly move into, for this group
 * only.
 */
function sharedHomesForGroup(
  addedModule: string,
  group: readonly GrowthForAggregation[],
  repoRoot: string,
): string[] {
  const [first, ...rest] = group;
  if (!first) return [];
  const pkg = packageOf(path.relative(repoRoot, addedModule));
  const homes = [...first.baseGraph.keys()].filter(
    (candidate) =>
      packageOf(path.relative(repoRoot, candidate)) === pkg &&
      rest.every((other) => other.baseGraph.has(candidate)),
  );
  return sortHomesLeavesFirst(homes, pkg, first.baseGraph, repoRoot);
}

/** Every added module two or more grown entries share and that has at least one candidate home. */
function sharedGrowthGroups(
  growths: readonly GrowthForAggregation[],
  repoRoot: string,
): SharedGrowthGroup[] {
  const groups: SharedGrowthGroup[] = [];
  for (const [addedModule, entries] of growthsByAddedModule(growths)) {
    if (entries.length < 2) continue;
    const homes = sharedHomesForGroup(addedModule, entries, repoRoot);
    if (homes.length > 0) groups.push({ addedModule, entries, homes });
  }
  return groups;
}

/** The grown entries of one group with how much each grew, bounded to `MAX_GROUP_ENTRIES`. */
function formatGrownEntries(entries: readonly GrowthForAggregation[]): string {
  const shown = entries
    .slice(0, MAX_GROUP_ENTRIES)
    .map((entry) => `${entry.id} (+${netGrowth(entry)})`);
  const hidden = entries.length - shown.length;
  const more = hidden > 0 ? `, and ${hidden} more entry(ies)` : '';
  return `${shown.join(', ')}${more}`;
}

/** One group's candidate homes, one per indented line, bounded to `MAX_SHARED_HOMES`. */
function formatCandidateHomes(homes: readonly string[], repoRoot: string): string {
  const shown = homes.slice(0, MAX_SHARED_HOMES);
  const hidden = homes.length - shown.length;
  const more = hidden > 0 ? `\n  (+${hidden} more)` : '';
  return `${shown.map((file) => `  ${path.relative(repoRoot, file)}`).join('\n')}${more}`;
}

/** One added module's block: what grew by it, and the homes those same entries already evaluate. */
function formatSharedGrowthGroup(group: SharedGrowthGroup, repoRoot: string): string {
  const added = path.relative(repoRoot, group.addedModule);
  return (
    `${added} -- newly evaluated by ${formatGrownEntries(group.entries)}\n` +
    `Entries that grew by ${added} already evaluate these modules at the merge-base (possible ` +
    `homes for a shared symbol; not a statement of ownership):\n` +
    formatCandidateHomes(group.homes, repoRoot)
  );
}

/**
 * When two or more entries grow by the SAME newly-added module, the per-entry diagnostic above
 * cannot show the shape that actually matters: there is no old edge to make lazy, because the
 * module is brand new, so "move it behind a dynamic import" is not even coherent advice. The
 * useful question is "where does this already have a home", and the answer is scoped to what
 * every affected entry already evaluates, under the added module's own package -- a real
 * candidate list instead of "somewhere in the repo".
 *
 * #2423's review: five reviewers each independently proposed a dynamic import for a constant that
 * a module already imported eagerly wherever it was needed; the fix was moving the constant
 * there. Nothing in any one entry's own message could show that shape, because each entry's
 * diagnostic only ever describes that one entry's own closure. This runs once, after every entry
 * has been evaluated, and is silent (`null`) unless at least two entries that actually GREW share
 * an added module and their merge-base intersection is non-empty.
 *
 * One block per added module (#2471 review). Two properties the shape has to keep: an entry whose
 * closure did not grow contributes nothing however many modules are new to it, and a home is only
 * ever printed under the added module whose grown entries all evaluate it -- never unioned across
 * groups and labelled as common to every failing entry.
 *
 * Homes are sorted with modules that have no in-package eager import of their own first -- it is
 * cheap here, since a candidate's forward edges are read straight off the base graph that
 * produced it, no extra tree read required -- because a leaf module is the safer home: adding a
 * symbol to it cannot itself grow anyone else's closure.
 */
export function describeSharedGrowthHomes(
  growths: readonly GrowthForAggregation[],
  repoRoot: string,
): string | null {
  const groups = sharedGrowthGroups(growths, repoRoot);
  if (groups.length === 0) return null;
  const shown = groups.slice(0, MAX_SHARED_GROUPS);
  const hidden = groups.length - shown.length;
  const blocks = shown.map((group) => formatSharedGrowthGroup(group, repoRoot));
  if (hidden > 0) blocks.push(`(+${hidden} more added module(s) shared by two or more entries)`);
  return blocks.join('\n\n');
}
