import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { AppError } from '@agent-device/kernel/errors';
import { roleSpellingsOfNode } from './node.ts';
import { tryParseSelectorChain } from './parse.ts';

export const FIND_LOCATORS = ['any', 'text', 'label', 'value', 'role', 'id'] as const;
export type FindLocator = (typeof FIND_LOCATORS)[number];
const FIND_LOCATOR_TOKENS = [
  'text',
  'label',
  'value',
  'role',
  'id',
] as const satisfies readonly FindLocator[];

export type FindAction =
  | { kind: 'click' }
  | { kind: 'focus' }
  | { kind: 'fill'; value: string }
  | { kind: 'type'; value: string }
  | { kind: 'get_text' }
  | { kind: 'get_attrs' }
  | { kind: 'exists' }
  | { kind: 'wait'; timeoutMs?: number }
  | { kind: 'list' };

export type ReadOnlyFindAction = 'exists' | 'wait' | 'get_text' | 'get_attrs' | 'list';

/**
 * Normalize click aliases and reject surplus arguments before either reader
 * discards them while building the action.
 */
export function readFindActionToken(tokens: readonly string[]): string | undefined {
  const lowered = tokens[0]?.toLowerCase();
  const action = lowered === 'press' || lowered === 'tap' ? 'click' : lowered;
  if (isBareFindAction(action) && tokens.length > 1) {
    throw new AppError('INVALID_ARGS', `find ${action} does not accept additional arguments.`);
  }
  if (action === 'get' && tokens.length > 2) {
    throw new AppError('INVALID_ARGS', 'find get accepts only text or attrs.');
  }
  if (action === 'wait' && tokens.length > 2) {
    throw new AppError('INVALID_ARGS', 'find wait accepts at most one timeout.');
  }
  return action;
}

/**
 * `find` is the one command whose observation-vs-mutation split is a
 * POSITIONAL, not the command name — so it cannot be settled statically by the
 * CLI grammar the way `snapshot`/`get`/`is` are. Both the read-only dispatch
 * (`dispatchFindReadOnlyViaRuntime`) and the mutating handler
 * (`handleFindCommands`) read this one definition, so `--record`'s dynamic
 * validation (#1271 stage 2) and the read-only routing can never disagree
 * about which sub-actions observe.
 */
export function isReadOnlyFindAction(action: FindAction['kind']): action is ReadOnlyFindAction {
  return (
    action === 'exists' ||
    action === 'wait' ||
    action === 'get_text' ||
    action === 'get_attrs' ||
    action === 'list'
  );
}

/**
 * #1625's ambiguity contract for every `find` action that binds one node: mutating actions and the
 * value reads (`get text`, `get attrs`, #4685). Several matches refuse unless `--first`/`--last`
 * picks one by position; `exists`, `wait`, and `list` never call this.
 */
export function narrowFindMatches(
  matches: readonly SnapshotNode[],
  flags: { findFirst?: boolean; findLast?: boolean } | undefined,
): SnapshotNode | undefined {
  if (flags?.findFirst) return matches[0];
  if (flags?.findLast) return matches.at(-1);
  return undefined;
}

/**
 * The one AMBIGUOUS_MATCH message every `find` refusal prints (#1597); each route attaches the
 * candidate list (`elementMatchCandidateDetails`) and its own dispatch disclosure.
 */
export function findAmbiguousMatchMessage(
  count: number,
  locator: FindLocator,
  query: string,
): string {
  return `find matched ${count} elements for ${locator} "${query}". Use a more specific locator or selector.`;
}

export type FindMatchOptions = {
  requireRect?: boolean;
};

type FindBestMatches = {
  matches: SnapshotNode[];
  score: number;
};

export function findBestMatchesByLocator(
  nodes: SnapshotNode[],
  locator: FindLocator,
  query: string,
  options: FindMatchOptions = {},
): FindBestMatches {
  const normalizedQuery = normalizeText(query);
  if (!normalizedQuery) return { matches: [], score: 0 };
  let bestScore = 0;
  const matches: SnapshotNode[] = [];
  for (const node of nodes) {
    if (options.requireRect && !node.rect) continue;
    const score = matchNode(node, locator, normalizedQuery);
    if (score <= 0) continue;
    if (score > bestScore) {
      bestScore = score;
      matches.length = 0;
      matches.push(node);
      continue;
    }
    if (score === bestScore) {
      matches.push(node);
    }
  }
  return { matches, score: bestScore };
}

function matchNode(node: SnapshotNode, locator: FindLocator, query: string): number {
  switch (locator) {
    case 'role':
      return matchRole(node, query);
    case 'label':
      return matchText(node.label, query);
    case 'value':
      return matchText(node.value, query);
    case 'id':
      return matchText(node.identifier, query);
    case 'text':
    case 'any':
    default:
      return Math.max(
        matchText(node.label, query),
        matchText(node.value, query),
        matchText(node.identifier, query),
      );
  }
}

function matchText(value: string | undefined, query: string): number {
  const normalized = normalizeText(value ?? '');
  if (!normalized) return 0;
  if (normalized === query) return 2;
  if (normalized.includes(query)) return 1;
  return 0;
}

function matchRole(node: SnapshotNode, query: string): number {
  // The package's one role-spelling reader (#3021, `node.ts`): the node's
  // canonical `kind` first, then its windowed legacy spelling. Exact scoring
  // is against the whole spellings; substring scoring stays on the leaf
  // segment because the retired locator substring-matched a last-`.`-segment
  // leaf, and an unrecognized dotted class keeps its package path in its
  // `kind` — substringing the full kind would let `find role=fenix` score
  // `org.mozilla.fenix.ReaderView` where the released query refused it.
  const spellings = roleSpellingsOfNode(node);
  // The query arrives `normalizeText`-ed, so the exact compare normalizes the
  // spellings the same way the selector term's `textEquals` does — that is the
  // locator/term agreement #3021 demands for whitespace-bearing class names.
  // Substring scoring stays on the raw spelling (the retired locator's leaf).
  if (spellings.some((spelling) => normalizeText(spelling) === query)) return 2;
  if (spellings.some((spelling) => roleLeafSegment(spelling).includes(query))) return 1;
  return 0;
}

/**
 * The substring-scoring view of one role spelling: its last `.`-separated
 * segment. This is deliberately the RETIRED LOCATOR's leaf (`split('.').pop()`
 * only), not the retired term spelling (`normalizeType`) — the term also
 * reduced a trailing `/` segment, and mirroring that here would drop substring
 * hits the released locator kept (query `y/z` still scores 1 against kind
 * `x.y/z` today). The term's `/`-reduced spelling rides as the windowed exact
 * alias instead, so term/locator agreement comes from the exact side, and each
 * surface's historical substring meaning is preserved. An AX-stripped query
 * (`link` against an `AXLink` node) likewise reaches the exact score through
 * the windowed alias, not through substring — the retired term already matched
 * that spelling exactly, so promoting it here is the parity #3021 requires.
 */
function roleLeafSegment(spelling: string): string {
  const lastDot = spelling.lastIndexOf('.');
  return lastDot === -1 ? spelling : spelling.slice(lastDot + 1);
}

export function normalizeText(value: string): string {
  return value.trim().toLowerCase().replaceAll(/\s+/g, ' ');
}

export type ParsedFindArgs = {
  locator: FindLocator;
  query: string;
  action: FindAction['kind'];
  value?: string;
  timeoutMs?: number;
};

/** Shared by `checkFindArgs` and `findCommand`, which validates already-parsed options. */
export const FIND_VALUE_REQUIRED_MESSAGE = 'find requires a value';

/**
 * Shared by both `Unsupported find action` throw sites (this file's raw-token
 * parser and `packages/command-surface/src/interaction/selectors.ts`'s typed CLI reader) so
 * the recovery guidance cannot drift between them. `find` has no longpress/
 * swipe action of its own — the fix is to inspect matches with the read-only
 * `list` action, then dispatch the gesture on the chosen @ref as its own
 * top-level command. (#1625: the old guidance said to run bare `find`, which
 * CLICKS a unique match — inspection guidance must never point at a mutation.)
 */
export const UNSUPPORTED_FIND_ACTION_HINT =
  'find actions: click (default; press/tap are aliases), list, focus, fill, type, exists, ' +
  'wait, get text, get attrs — there is no longpress/swipe find action. Run ' +
  'find text "<text>" list to inspect every match with its @ref without acting, then dispatch ' +
  'the gesture on the chosen ref, e.g. longpress @eNN.';

export type FindArgumentCheck =
  | { ok: true; parsed: ParsedFindArgs }
  | { ok: false; code: 'INVALID_ARGS'; message: string };

/**
 * `find`'s positional and flag validation, in one place for the same reason
 * {@link isReadOnlyFindAction} is: both daemon entry points (the read-only
 * `dispatchFindReadOnlyViaRuntime` fast path and the mutating `handleFindCommands`) ran
 * their own copies of these three checks with hand-repeated messages, so a rule change
 * had to be made twice to hold. The caller decides how to surface a failure — the
 * daemon returns it as a response, other surfaces may throw — so this returns the
 * refusal instead of choosing a mechanism.
 *
 * Action-token validation still comes from {@link parseFindArgs}, which throws; that is
 * unchanged and callers see it exactly as before.
 */
export function checkFindArgs(
  args: readonly string[],
  flags?: { findFirst?: boolean; findLast?: boolean },
): FindArgumentCheck {
  if (args.length === 0) {
    return { ok: false, code: 'INVALID_ARGS', message: 'find requires a locator or text' };
  }
  const parsed = parseFindArgs([...args]);
  if (!parsed.query) {
    return { ok: false, code: 'INVALID_ARGS', message: FIND_VALUE_REQUIRED_MESSAGE };
  }
  if (flags?.findFirst && flags?.findLast) {
    return {
      ok: false,
      code: 'INVALID_ARGS',
      message: 'find accepts only one of --first or --last',
    };
  }
  return { ok: true, parsed };
}

/** Single-token actions carrying no extra arguments. */
const BARE_FIND_ACTIONS = ['exists', 'list', 'click', 'focus'] as const;
type BareFindAction = (typeof BARE_FIND_ACTIONS)[number];

function isBareFindAction(action: string | undefined): action is BareFindAction {
  return BARE_FIND_ACTIONS.includes(action as BareFindAction);
}

function isExplicitFindLocatorToken(
  token: string | undefined,
): token is (typeof FIND_LOCATOR_TOKENS)[number] {
  return FIND_LOCATOR_TOKENS.includes(token as (typeof FIND_LOCATOR_TOKENS)[number]);
}

/**
 * Split an optional leading locator token from `find` positionals. A leading `any` counts as an
 * explicit locator only when followed by one of the five locator words so inputs like
 * `find any list`, `find any exists`, and `find any wait 5` keep searching for `"any"`.
 */
export function splitFindLocator(args: readonly string[]): {
  locator: FindLocator;
  queryIndex: 0 | 1;
} {
  const first = args[0];
  if (
    isExplicitFindLocatorToken(first) ||
    (first === 'any' && isExplicitFindLocatorToken(args[1]))
  ) {
    return { locator: first as FindLocator, queryIndex: 1 };
  }
  return { locator: 'any', queryIndex: 0 };
}

export function parseFindArgs(args: string[]): ParsedFindArgs {
  const { locator, queryIndex } = splitFindLocator(args);
  const query = args[queryIndex] ?? '';
  const actionTokens = args.slice(queryIndex + 1);
  if (actionTokens.length === 0) {
    return { locator, query, action: 'click' };
  }
  const action = readFindActionToken(actionTokens);
  if (isBareFindAction(action)) return { locator, query, action };
  if (action === 'get') {
    return { locator, query, action: parseFindGetSubAction(actionTokens[1]) };
  }
  if (action === 'wait') {
    const timeoutMs = parseTimeout(actionTokens[1]);
    return { locator, query, action: 'wait', timeoutMs: timeoutMs ?? undefined };
  }
  if (action === 'fill' || action === 'type') {
    // `undefined` when NO value token followed, `''` when an empty one did: `find <q> fill ""`
    // is the clear request (#2063) and must stay distinguishable from a forgotten argument.
    const valueTokens = actionTokens.slice(1);
    return {
      locator,
      query,
      action,
      value: valueTokens.length === 0 ? undefined : valueTokens.join(' '),
    };
  }
  throw new AppError('INVALID_ARGS', `Unsupported find action: ${actionTokens[0]}`, {
    hint: UNSUPPORTED_FIND_ACTION_HINT,
  });
}

function parseFindGetSubAction(token: string | undefined): 'get_text' | 'get_attrs' {
  const sub = token?.toLowerCase();
  if (sub === 'text') return 'get_text';
  if (sub === 'attrs') return 'get_attrs';
  throw new AppError('INVALID_ARGS', 'find get only supports text or attrs');
}

export function parseFindSelectorExpression(locator: FindLocator, query: string): string | null {
  if (locator !== 'any') return null;
  if (!query.includes('=') && !query.includes('||')) return null;
  return tryParseSelectorChain(query) ? query : null;
}

function parseTimeout(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Whether the positionals are a complete `find` whose action types nothing. */
export function isNonTypingFind(positionals: readonly string[]): boolean {
  try {
    const { action } = parseFindArgs([...positionals]);
    return action !== 'fill' && action !== 'type';
  } catch {
    return false;
  }
}
