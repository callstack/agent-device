import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { RegExpParser, visitRegExpAST, type AST } from '@eslint-community/regexpp';
import { normalizeText } from './shared.ts';

const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern uses constructs that the bounded matcher cannot safely execute.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
const MAX_VALUE_LENGTH = 8192;
const MAX_CACHED_PATTERNS = 128;
const parser = new RegExpParser();
const matcherCache = new Map<string, { literal: string } | { regex: RegExp }>();

export function matchesMaestroRegex(value: string, pattern: string): boolean {
  const matcher = matcherForPattern(pattern);
  if ('literal' in matcher) return normalizeText(value) === normalizeText(matcher.literal);
  if (value.length > MAX_VALUE_LENGTH) return false;
  if (normalizeText(value) === normalizeText(pattern)) return true;
  return matcher.regex.test(value);
}

function matcherForPattern(pattern: string): { literal: string } | { regex: RegExp } {
  const cached = matcherCache.get(pattern);
  if (cached) return cached;
  const literal = literalFromMaestroRegex(pattern);
  let matcher: { literal: string } | { regex: RegExp };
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
    onAlternativeEnter: assertDisjointAlternativeQuantifiers,
  });
}

function assertDisjointAlternativeQuantifiers(node: AST.Alternative): void {
  for (let index = 0; index < node.elements.length; index += 1) {
    const first = node.elements[index];
    if (first?.type === 'Quantifier' && first.max !== first.min) {
      assertDisjointFollowingQuantifiers(node.elements, index, first);
    } else if (first?.type === 'Group' || first?.type === 'CapturingGroup') {
      assertDisjointGroupedQuantifiers(node.elements, index, first);
    }
  }
}

function assertDisjointGroupedQuantifiers(
  elements: AST.Alternative['elements'],
  index: number,
  group: AST.Group | AST.CapturingGroup,
): void {
  const nested: AST.Quantifier[] = [];
  visitRegExpAST(group, {
    onQuantifierEnter(node) {
      if (node.max > node.min) nested.push(node);
    },
  });
  if (nested.length === 0) return;
  for (const later of elements.slice(index + 1)) {
    if (later.type !== 'Quantifier' || later.max === later.min) continue;
    if (nested.some((earlier) => !quantifiedAtomsAreDisjoint(earlier.element, later.element))) {
      unsafeMaestroRegex();
    }
  }
}

function assertDisjointFollowingQuantifiers(
  elements: AST.Alternative['elements'],
  index: number,
  first: AST.Quantifier,
): void {
  for (let next = index + 1; next < elements.length; next += 1) {
    const element = elements[next];
    if (!element) break;
    if (element.type === 'Assertion') {
      assertSafeAssertion(element);
      continue;
    }
    if (element.type === 'Group' || element.type === 'CapturingGroup') unsafeMaestroRegex();
    if (element?.type === 'Quantifier') {
      assertSafeFollowingQuantifier(first, element);
      if (element.min === 0) continue;
    }
    break;
  }
}

function assertSafeAssertion(element: AST.Assertion): void {
  if ('alternatives' in element) unsafeMaestroRegex();
}

function assertSafeFollowingQuantifier(first: AST.Quantifier, later: AST.Quantifier): void {
  if (later.max > later.min && !quantifiedAtomsAreDisjoint(first.element, later.element)) {
    unsafeMaestroRegex();
  }
}

function quantifiedAtomsAreDisjoint(
  left: AST.QuantifiableElement,
  right: AST.QuantifiableElement,
): boolean {
  if (left.type === 'Character' && right.type === 'Character') {
    return (
      String.fromCodePoint(left.value).toLocaleLowerCase() !==
      String.fromCodePoint(right.value).toLocaleLowerCase()
    );
  }
  return (
    (left.raw === String.raw`\d` && right.raw === String.raw`\s`) ||
    (left.raw === String.raw`\s` && right.raw === String.raw`\d`)
  );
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
