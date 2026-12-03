import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { RE2JS } from 're2js';

export const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern exceeds 256 characters or needs backreferences or lookaround.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
// Same matches as JavaScript RegExp `^(?:pattern)$` with the `ims` flags.
const MAESTRO_REGEX_FLAGS = RE2JS.CASE_INSENSITIVE | RE2JS.MULTILINE | RE2JS.DOTALL;

export type MaestroTextMatcher = (value: string) => boolean;

/** Compiles a Maestro selector value to a linear-time matcher, or throws `maestro_selector_regex_unsafe`. */
export function compileMaestroRegex(pattern: string): MaestroTextMatcher {
  const literal = pattern.toLocaleLowerCase();
  const matchesLiteral = (value: string) => value.toLocaleLowerCase() === literal;
  const anchored = `^(?:${pattern})$`;
  if (![...pattern].some((character) => REGEX_SYNTAX.has(character))) return matchesLiteral;
  try {
    new RegExp(anchored, 'ims');
  } catch {
    return matchesLiteral;
  }
  if (pattern.length > MAX_PATTERN_LENGTH) unsafeMaestroRegex();
  let regex: RE2JS;
  try {
    regex = RE2JS.compile(RE2JS.translateRegExp(anchored), MAESTRO_REGEX_FLAGS);
  } catch {
    unsafeMaestroRegex();
  }
  return (value) => regex.test(value);
}

function unsafeMaestroRegex(): never {
  throw new AppError('INVALID_ARGS', 'Maestro selector regular expression is not supported.', {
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
