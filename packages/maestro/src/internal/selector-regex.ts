import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { normalizeText } from './shared.ts';

const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern uses constructs that the bounded matcher cannot safely execute.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
const MAX_VALUE_LENGTH = 8192;
const UNSUPPORTED_PATTERN_SYNTAX = new Set(['(', ')', '{', '}', '|', '[', ']']);
const VARIABLE_QUANTIFIERS = new Set(['*', '+', '?']);

export function matchesMaestroRegex(value: string, pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) unsafeMaestroRegex();
  assertBoundedMaestroPattern(pattern);
  if (value.length > MAX_VALUE_LENGTH) return false;
  if (normalizeText(value) === normalizeText(pattern)) return true;
  try {
    return new RegExp(`^(?:${pattern})$`, 'ims').test(value);
  } catch {
    return value.toLocaleLowerCase() === pattern.toLocaleLowerCase();
  }
}

// No groups, alternatives, classes, or counted repeats means one variable quantifier can only
// repeat one atom. The matcher has linear work for this deliberately narrow subset.
function assertBoundedMaestroPattern(pattern: string): void {
  let escaped = false;
  for (const character of pattern) {
    if (escaped) {
      if (/[1-9]/.test(character)) unsafeMaestroRegex();
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (UNSUPPORTED_PATTERN_SYNTAX.has(character)) unsafeMaestroRegex();
  }
  if (countVariableQuantifiers(pattern) > 1) unsafeMaestroRegex();
}

function countVariableQuantifiers(pattern: string): number {
  let escaped = false;
  let count = 0;
  for (const character of pattern) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (VARIABLE_QUANTIFIERS.has(character)) count += 1;
  }
  return count;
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
