import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { RegExpParser, visitRegExpAST, type AST } from '@eslint-community/regexpp';
import { normalizeText } from './shared.ts';

const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern uses constructs that the bounded matcher cannot safely execute.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
const MAX_CACHED_PATTERNS = 128;
const MAX_PATTERN_PATHS = 32;
const parser = new RegExpParser();
type RegexElement = AST.Alternative['elements'][number];
type LiteralMatcher = { literal: string; lineRegex?: RegExp };
type Matcher = LiteralMatcher | { regex: RegExp };
const matcherCache = new Map<string, Matcher>();

export function matchesMaestroRegex(value: string, pattern: string): boolean {
  const matcher = matcherForPattern(pattern);
  if ('literal' in matcher) return matchesLiteral(value, matcher);
  if (normalizeText(value) === normalizeText(pattern)) return true;
  return matcher.regex.test(value);
}

function matchesLiteral(value: string, matcher: LiteralMatcher): boolean {
  if (normalizeText(value) === normalizeText(matcher.literal)) return true;
  if (matcher.literal.length > MAX_PATTERN_LENGTH) {
    return matchesLongLiteralLine(value, matcher.literal);
  }
  matcher.lineRegex ??= new RegExp(
    `^(?:${matcher.literal.replaceAll(/[\\^$.*+?()[\]{}|]/g, '\\$&')})$`,
    'im',
  );
  return matcher.lineRegex.test(value);
}

function matchesLongLiteralLine(value: string, literal: string): boolean {
  const text = value.toLowerCase();
  const query = literal.toLowerCase();
  for (let index = text.indexOf(query); index >= 0; index = text.indexOf(query, index + 1)) {
    const before = index === 0 || isLineTerminator(text[index - 1]);
    const after = index + query.length;
    if (before && (after === text.length || isLineTerminator(text[after]))) return true;
  }
  return false;
}

function isLineTerminator(character: string | undefined): boolean {
  return (
    character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029'
  );
}

function matcherForPattern(pattern: string): Matcher {
  const cached = matcherCache.get(pattern);
  if (cached) return cached;
  const literal = literalFromMaestroRegex(pattern);
  let matcher: Matcher;
  if (literal !== undefined) {
    matcher = { literal };
  } else {
    if (pattern.length > MAX_PATTERN_LENGTH) unsafeMaestroRegex();
    assertBoundedMaestroPattern(pattern);
    try {
      matcher = { regex: new RegExp(`^(?:${pattern})$`, 'ims') };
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

function assertBoundedMaestroPattern(pattern: string): void {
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
      if (node.element.type !== 'Group' && node.element.type !== 'CapturingGroup') return;
      if (node.element.alternatives.length > 1) unsafeMaestroRegex();
      visitRegExpAST(node.element, { onQuantifierEnter: unsafeMaestroRegex });
    },
  });
  for (const alternative of parsed.alternatives) {
    for (const path of expandedPaths(alternative.elements)) assertDisjointQuantifiers(path);
  }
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
    return !element.negate && (element.kind === 'digit' || element.kind === 'word');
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
