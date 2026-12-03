import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { RegExpParser, visitRegExpAST, type AST } from '@eslint-community/regexpp';

export const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern or the text matched against it exceeds the bounded matcher's limits.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
const MAX_VALUE_LENGTH = 4096;
const MAX_PATHS = 32;
const MAX_CACHED_PATTERNS = 128;
const parser = new RegExpParser();
type Element = AST.Alternative['elements'][number];
const compiled = new Map<string, RegExp | undefined>();

export function matchesMaestroRegex(value: string, pattern: string): boolean {
  const regex = compileMaestroRegex(pattern);
  if (!regex) return value.toLocaleLowerCase() === pattern.toLocaleLowerCase();
  if (value.length > MAX_VALUE_LENGTH) unsafeMaestroRegex();
  return regex.test(value);
}

/** Throws `maestro_selector_regex_unsafe` when the pattern cannot run within the bounded matcher. */
export function assertMaestroRegexSupported(pattern: string): void {
  compileMaestroRegex(pattern);
}

function compileMaestroRegex(pattern: string): RegExp | undefined {
  if (compiled.has(pattern)) return compiled.get(pattern);
  let regex: RegExp | undefined;
  if (hasRegexSyntax(pattern)) {
    try {
      regex = new RegExp(`^(?:${pattern})$`, 'ims');
    } catch {
      regex = undefined;
    }
    if (regex) assertBoundedPattern(pattern);
  }
  if (compiled.size >= MAX_CACHED_PATTERNS) compiled.delete(compiled.keys().next().value!);
  compiled.set(pattern, regex);
  return regex;
}

function hasRegexSyntax(pattern: string): boolean {
  return [...pattern].some((character) => REGEX_SYNTAX.has(character));
}

function assertBoundedPattern(pattern: string): void {
  if (pattern.length > MAX_PATTERN_LENGTH) unsafeMaestroRegex();
  let parsed: AST.Pattern;
  try {
    parsed = parser.parsePattern(pattern);
  } catch {
    unsafeMaestroRegex();
  }
  visitRegExpAST(parsed, {
    onBackreferenceEnter: unsafeMaestroRegex,
    onAssertionEnter(node) {
      if ('alternatives' in node) unsafeMaestroRegex();
    },
    onQuantifierEnter(node) {
      if (!isGroup(node.element)) return;
      if (node.max > node.min) unsafeMaestroRegex();
      visitRegExpAST(node.element, {
        onGroupEnter: refuseAlternatives,
        onCapturingGroupEnter: refuseAlternatives,
        onQuantifierEnter: unsafeMaestroRegex,
      });
    },
  });
  for (const path of expandPaths(parsed.alternatives)) assertDisjointRepetitions(path);
}

function refuseAlternatives(group: AST.Group | AST.CapturingGroup): void {
  if (group.alternatives.length > 1) unsafeMaestroRegex();
}

function isGroup(element: AST.Node): boolean {
  return element.type === 'Group' || element.type === 'CapturingGroup';
}

function expandPaths(alternatives: AST.Alternative[]): Element[][] {
  const paths: Element[][] = [];
  for (const alternative of alternatives) {
    let branches: Element[][] = [[]];
    for (const element of alternative.elements) {
      const choices =
        element.type === 'Group' || element.type === 'CapturingGroup'
          ? expandPaths(element.alternatives)
          : [[element]];
      branches = branches.flatMap((prefix) => choices.map((choice) => [...prefix, ...choice]));
      if (branches.length > MAX_PATHS) unsafeMaestroRegex();
    }
    paths.push(...branches);
  }
  if (paths.length > MAX_PATHS) unsafeMaestroRegex();
  return paths;
}

// Two variable repetitions backtrack against each other when the left one can consume everything
// between them and the right atom overlaps the left atom.
function assertDisjointRepetitions(path: Element[]): void {
  for (const [index, left] of path.entries()) {
    if (!isVariable(left)) continue;
    for (const next of path.slice(index + 1)) {
      if (next.type === 'Assertion') continue;
      const overlaps = atomsOverlap(left.element, next.type === 'Quantifier' ? next.element : next);
      if (isVariable(next)) {
        if (overlaps && !isTrailingWildcard(path, next)) unsafeMaestroRegex();
        if (next.min === 0 || overlaps) continue;
      } else if (overlaps) {
        continue;
      }
      break;
    }
  }
}

function isVariable(element: Element): element is AST.Quantifier {
  return element.type === 'Quantifier' && element.max > element.min;
}

function isTrailingWildcard(path: Element[], quantifier: AST.Quantifier): boolean {
  return (
    quantifier.element.type === 'CharacterSet' &&
    quantifier.element.kind === 'any' &&
    path.slice(path.indexOf(quantifier) + 1).every((element) => element.type === 'Assertion')
  );
}

function atomsOverlap(left: AST.QuantifiableElement, right: AST.QuantifiableElement): boolean {
  if (isGroup(left) || isGroup(right)) return true;
  if (!isAsciiOnly(left) && !isAsciiOnly(right)) return true;
  const leftMatcher = new RegExp(`^(?:${left.raw})$`, 'is');
  const rightMatcher = new RegExp(`^(?:${right.raw})$`, 'is');
  for (let codePoint = 0; codePoint < 128; codePoint += 1) {
    const character = String.fromCharCode(codePoint);
    if (leftMatcher.test(character) && rightMatcher.test(character)) return true;
  }
  return false;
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

export function literalFromMaestroRegex(pattern: string): string | undefined {
  try {
    new RegExp(pattern);
  } catch {
    return pattern;
  }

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
