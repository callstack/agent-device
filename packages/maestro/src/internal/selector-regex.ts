import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { RegExpParser, visitRegExpAST, type AST } from '@eslint-community/regexpp';
import { normalizeText } from './shared.ts';

export const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern uses constructs that the bounded matcher cannot safely execute.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
  // Incomplete snapshot text or the matching work limit prevents a definite selector result.
  indeterminate: { reason: 'maestro_selector_regex_indeterminate' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
const MAX_COUNTED_REPETITION = 10_000;
const MAX_CACHED_PATTERNS = 128;
const MAX_PATTERN_PATHS = 32;
const MAX_MULTILINE_VALUE_LENGTH = 16_384;
const MAX_MULTILINE_WORK = 4_000_000;
const MAX_ORDERED_WORK = 1_000_000;
const parser = new RegExpParser();
type RegexElement = AST.Alternative['elements'][number];
type LiteralMatcher = { literal: string; wholeOnly: boolean; lineRegex?: RegExp };
type GenericMatcher = {
  regex: RegExp;
  multilineRegex: RegExp;
  canSpanLines: boolean;
  initialLiteral?: RegExp;
};
type Matcher = LiteralMatcher | { runs: RegExp[] } | GenericMatcher;
const matcherCache = new Map<string, Matcher>();

export function requiresExactMaestroRegexMatch(pattern: string): boolean {
  return pattern.length > MAX_PATTERN_LENGTH && hasRegexSyntax(pattern);
}

/**
 * Returns a match or throws AppError with `maestro_selector_regex_unsafe` or
 * `maestro_selector_regex_indeterminate`.
 */
export function matchesMaestroRegex(
  value: string,
  pattern: string,
  deferLongPatternRefusal = false,
): boolean {
  if (requiresExactMaestroRegexMatch(pattern)) {
    if (normalizeText(value) === normalizeText(pattern)) return true;
    if (deferLongPatternRefusal) return false;
    unsafeMaestroRegex();
  }
  const matcher = matcherForPattern(pattern);
  if ('literal' in matcher) return matchesLiteral(value, matcher);
  if (normalizeText(value) === normalizeText(pattern)) return true;
  if ('runs' in matcher) return matchesOrderedRuns(value, pattern, matcher.runs);
  return matchesGenericRegex(value, matcher);
}

function matchesGenericRegex(value: string, matcher: GenericMatcher): boolean {
  if (!hasLineTerminator(value)) return matcher.regex.test(value);
  if (value.length <= MAX_MULTILINE_VALUE_LENGTH) {
    if (!matcher.canSpanLines || withinMultilineWorkLimit(value, matcher.initialLiteral)) {
      return matcher.multilineRegex.test(value);
    }
    if (matcher.regex.test(value)) return true;
  }
  if (matchesAnyLine(value, matcher.regex)) return true;
  if (matcher.canSpanLines) throw createMaestroSelectorIndeterminateError();
  return false;
}

function matchesLiteral(value: string, matcher: LiteralMatcher): boolean {
  if (normalizeText(value) === normalizeText(matcher.literal)) return true;
  if (matcher.wholeOnly) return false;
  if (matcher.literal.length > MAX_PATTERN_LENGTH) {
    return matchesLongLiteralLine(value, matcher.literal);
  }
  matcher.lineRegex ??= new RegExp(
    `^(?:${matcher.literal.replaceAll(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`)})$`,
    'im',
  );
  return matcher.lineRegex.test(value);
}

function matchesLongLiteralLine(value: string, literal: string): boolean {
  const text = value.toLowerCase();
  const query = literal.toLowerCase();
  const fallbacks = literalPrefixFallbacks(query);
  let matched = 0;
  for (let index = 0; index < text.length; index += 1) {
    while (matched > 0 && text[index] !== query[matched]) matched = fallbacks[matched - 1]!;
    if (text[index] === query[matched]) matched += 1;
    if (matched !== query.length) continue;
    const start = index + 1 - matched;
    const before = start === 0 || isLineTerminator(text[start - 1]);
    const after = index + 1 === text.length || isLineTerminator(text[index + 1]);
    if (before && after) return true;
    matched = fallbacks[matched - 1]!;
  }
  return false;
}

function literalPrefixFallbacks(query: string): Uint32Array {
  const fallbacks = new Uint32Array(query.length);
  let matched = 0;
  for (let index = 1; index < query.length; index += 1) {
    while (matched > 0 && query[index] !== query[matched]) matched = fallbacks[matched - 1]!;
    if (query[index] === query[matched]) matched += 1;
    fallbacks[index] = matched;
  }
  return fallbacks;
}

function isLineTerminator(character: string | undefined): boolean {
  return (
    character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029'
  );
}

function hasLineTerminator(value: string): boolean {
  return /[\n\r\u2028\u2029]/.test(value);
}

function withinMultilineWorkLimit(value: string, initialLiteral?: RegExp): boolean {
  // With the multiline start anchor, each line boundary can restart a scan of the remaining suffix.
  let work = value.length;
  for (let index = 0; index < value.length; index += 1) {
    if (!isLineTerminator(value[index])) continue;
    if (initialLiteral) {
      initialLiteral.lastIndex = index + 1;
      if (!initialLiteral.test(value)) continue;
    }
    work += value.length - index - 1;
    if (work > MAX_MULTILINE_WORK) return false;
  }
  return true;
}

function matchesAnyLine(value: string, regex: RegExp): boolean {
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (!isLineTerminator(value[index])) continue;
    if (regex.test(value.slice(start, index))) return true;
    start = index + 1;
  }
  return regex.test(value.slice(start));
}

function matchesOrderedRuns(value: string, pattern: string, runs: RegExp[]): boolean {
  let cursor = 0;
  let work = 0;
  for (const [index, run] of runs.entries()) {
    const needsLineStart = index === 0 && !pattern.startsWith('.*');
    const needsLineEnd = index === runs.length - 1 && !pattern.endsWith('.*');
    let start = cursor;
    for (; start <= value.length; start += 1) {
      if ((work += 1 + run.source.length) > MAX_ORDERED_WORK) {
        throw createMaestroSelectorIndeterminateError();
      }
      const end = orderedRunEnd(value, run, start, needsLineStart, needsLineEnd);
      if (end === undefined) continue;
      cursor = end;
      break;
    }
    if (start > value.length) return false;
  }
  return true;
}

function orderedRunEnd(
  value: string,
  run: RegExp,
  start: number,
  needsLineStart: boolean,
  needsLineEnd: boolean,
): number | undefined {
  if (needsLineStart && !atLineStart(value, start)) return undefined;
  run.lastIndex = start;
  if (!run.test(value)) return undefined;
  const end = run.lastIndex;
  return needsLineEnd && !atLineEnd(value, end) ? undefined : end;
}

function atLineStart(value: string, index: number): boolean {
  return index === 0 || isLineTerminator(value[index - 1]);
}

function atLineEnd(value: string, index: number): boolean {
  return index === value.length || isLineTerminator(value[index]);
}

function matcherForPattern(pattern: string): Matcher {
  const cached = matcherCache.get(pattern);
  if (cached) return cached;
  const literal = literalFromMaestroRegex(pattern);
  let matcher: Matcher;
  if (literal !== undefined) {
    let wholeOnly = false;
    try {
      new RegExp(pattern);
    } catch {
      wholeOnly = true;
    }
    matcher = { literal, wholeOnly };
  } else {
    if (pattern.length > MAX_PATTERN_LENGTH) unsafeMaestroRegex();
    const bounded = assertBoundedMaestroPattern(pattern);
    try {
      matcher =
        'runs' in bounded
          ? bounded
          : {
              regex: new RegExp(`^(?:${pattern})$`, 'is'),
              multilineRegex: new RegExp(`^(?:${pattern})$`, 'ims'),
              ...bounded,
            };
    } catch {
      unsafeMaestroRegex();
    }
  }
  if (matcherCache.size >= MAX_CACHED_PATTERNS) {
    matcherCache.delete(matcherCache.keys().next().value!);
  }
  matcherCache.set(pattern, matcher);
  return matcher;
}

function assertBoundedMaestroPattern(
  pattern: string,
): Pick<GenericMatcher, 'canSpanLines' | 'initialLiteral'> | { runs: RegExp[] } {
  let parsed: AST.Pattern;
  try {
    parsed = parser.parsePattern(pattern);
  } catch {
    unsafeMaestroRegex();
  }
  let ambiguousGroups = 0;
  const countAlternatives = (count: number): void => {
    if (count > 1 && ++ambiguousGroups > 4) unsafeMaestroRegex();
  };
  visitRegExpAST(parsed, {
    onBackreferenceEnter: unsafeMaestroRegex,
    onAssertionEnter(node) {
      if ('alternatives' in node) unsafeMaestroRegex();
    },
    onGroupEnter(node) {
      countAlternatives(node.alternatives.length);
    },
    onCapturingGroupEnter(node) {
      countAlternatives(node.alternatives.length);
    },
    onQuantifierEnter(node) {
      if (
        node.min > MAX_COUNTED_REPETITION ||
        (Number.isFinite(node.max) && node.max > MAX_COUNTED_REPETITION)
      ) {
        unsafeMaestroRegex();
      }
      visitRegExpAST(node.element, {
        onGroupEnter(group) {
          if (group.alternatives.length > 1) unsafeMaestroRegex();
        },
        onCapturingGroupEnter(group) {
          if (group.alternatives.length > 1) unsafeMaestroRegex();
        },
        onQuantifierEnter: unsafeMaestroRegex,
      });
    },
  });
  const ordered = orderedLiteralRuns(parsed);
  if (ordered) return { runs: ordered };
  for (const alternative of parsed.alternatives) {
    for (const path of expandedPaths(alternative.elements)) assertDisjointQuantifiers(path);
  }
  let initialLiteral = '';
  if (parsed.alternatives.length === 1) {
    for (const element of parsed.alternatives[0]!.elements) {
      if (element.type !== 'Character') break;
      initialLiteral += element.raw;
    }
  }
  return {
    canSpanLines: parsed.alternatives.some((alternative) =>
      alternative.elements.some(elementCanSpanLines),
    ),
    ...(initialLiteral ? { initialLiteral: new RegExp(initialLiteral, 'iy') } : {}),
  };
}

function orderedLiteralRuns(pattern: AST.Pattern): RegExp[] | undefined {
  if (pattern.alternatives.length !== 1) return undefined;
  const elements = pattern.alternatives[0]!.elements;
  const wildcard = (element: RegexElement): boolean =>
    element.type === 'Quantifier' &&
    element.element.type === 'CharacterSet' &&
    element.element.kind === 'any' &&
    element.min === 0 &&
    element.max === Infinity &&
    element.greedy;
  if (elements.filter(wildcard).length < 2) return undefined;
  if (elements.some((element) => element.type !== 'Character' && !wildcard(element))) {
    return undefined;
  }
  return pattern.raw
    .split('.*')
    .filter(Boolean)
    .map((source) => new RegExp(source, 'iy'));
}

function elementCanSpanLines(element: RegexElement): boolean {
  if (element.type === 'Assertion') return false;
  if (element.type === 'Quantifier') return elementCanSpanLines(element.element);
  if (element.type === 'Group' || element.type === 'CapturingGroup') {
    return element.alternatives.some((alternative) =>
      alternative.elements.some(elementCanSpanLines),
    );
  }
  const atom = new RegExp(`^(?:${element.raw})$`, 'is');
  return ['\n', '\r', '\u2028', '\u2029'].some((character) => atom.test(character));
}

function expandedPaths(elements: AST.Alternative['elements']): RegexElement[][] {
  let paths: RegexElement[][] = [[]];
  for (const element of elements) {
    paths = appendElement(paths, element);
  }
  return paths;
}

function appendElement(paths: RegexElement[][], element: RegexElement): RegexElement[][] {
  const isGroup = element.type === 'Group' || element.type === 'CapturingGroup';
  const branches = isGroup
    ? element.alternatives.flatMap((alternative) => expandedPaths(alternative.elements))
    : [[element]];
  const next: RegexElement[][] = [];
  for (const prefix of paths) {
    for (const branch of branches) {
      if (isGroup) assertSafeGroupAfterQuantifier(prefix.at(-1), branch);
      next.push([...prefix, ...branch]);
      if (next.length > MAX_PATTERN_PATHS) unsafeMaestroRegex();
    }
  }
  return next;
}

function assertSafeGroupAfterQuantifier(
  previous: RegexElement | undefined,
  branch: RegexElement[],
) {
  if (previous?.type !== 'Quantifier' || previous.max === previous.min) return;
  const first = branch.find((element) => element.type !== 'Assertion');
  if (!first || (first.type === 'Quantifier' && first.min === 0)) unsafeMaestroRegex();
  const atom = first.type === 'Quantifier' ? first.element : first;
  if (!quantifiedAtomsAreDisjoint(previous.element, atom)) unsafeMaestroRegex();
}

function assertDisjointQuantifiers(path: RegexElement[]): void {
  const quantifiers = path.flatMap((element, index) =>
    element.type === 'Quantifier' && element.max > element.min ? [{ element, index }] : [],
  );
  for (let left = 0; left < quantifiers.length; left += 1) {
    for (let right = left + 1; right < quantifiers.length; right += 1) {
      const later = quantifiers[right]!;
      if (later.index === path.length - 1 && isTrailingWildcard(later.element)) continue;
      if (!quantifiedAtomsAreDisjoint(quantifiers[left]!.element.element, later.element.element)) {
        unsafeMaestroRegex();
      }
    }
  }
}

function isTrailingWildcard(quantifier: AST.Quantifier): boolean {
  return quantifier.element.raw === '.' && quantifier.max === Infinity && quantifier.min <= 1;
}

function quantifiedAtomsAreDisjoint(
  left: AST.QuantifiableElement,
  right: AST.QuantifiableElement,
): boolean {
  if (
    left.type === 'Group' ||
    left.type === 'CapturingGroup' ||
    right.type === 'Group' ||
    right.type === 'CapturingGroup'
  ) {
    return false;
  }
  if (!isAsciiOnly(left) && !isAsciiOnly(right)) return false;
  const leftMatcher = new RegExp(`^(?:${left.raw})$`, 'is');
  const rightMatcher = new RegExp(`^(?:${right.raw})$`, 'is');
  for (let codePoint = 0; codePoint < 128; codePoint += 1) {
    const character = String.fromCharCode(codePoint);
    if (leftMatcher.test(character) && rightMatcher.test(character)) return false;
  }
  return true;
}

function isAsciiOnly(element: AST.QuantifiableElement): boolean {
  if (element.type === 'Character') return element.value < 128;
  if (element.type === 'CharacterSet') {
    return (element.kind === 'digit' || element.kind === 'word') && !element.negate;
  }
  if (element.type !== 'CharacterClass' || element.negate) return false;
  return element.elements.every((part) => {
    if (part.type === 'Character') return part.value < 128;
    if (part.type === 'CharacterClassRange') return part.max.value < 128;
    return part.type === 'CharacterSet' && isAsciiOnly(part);
  });
}

function unsafeMaestroRegex(): never {
  throw new AppError('INVALID_ARGS', 'Maestro selector regular expression is too complex.', {
    reason: MAESTRO_SELECTOR_REGEX_REASONS.unsafe.reason,
    retriable: false,
  });
}

export function createMaestroSelectorIndeterminateError(): AppError {
  return new AppError('UNSUPPORTED_OPERATION', 'Maestro could not decide the selector match.', {
    reason: MAESTRO_SELECTOR_REGEX_REASONS.indeterminate.reason,
    retriable: false,
  });
}

export function literalFromMaestroRegex(pattern: string): string | undefined {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return hasRegexSyntax(pattern) ? undefined : pattern;
  }
  try {
    new RegExp(pattern);
  } catch {
    return pattern;
  }

  return literalFromEscapedPattern(pattern);
}

function hasRegexSyntax(pattern: string): boolean {
  for (const character of pattern) {
    if (REGEX_SYNTAX.has(character)) return true;
  }
  return false;
}

function literalFromEscapedPattern(pattern: string): string | undefined {
  let literal = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character !== '\\') {
      if (REGEX_SYNTAX.has(character)) return undefined;
      literal += character;
      continue;
    }

    const escaped = pattern[index + 1];
    if (escaped === undefined || !REGEX_SYNTAX.has(escaped)) return undefined;
    literal += escaped;
    index += 1;
  }
  return literal;
}
