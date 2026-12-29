import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { RE2JS } from 're2js';

const MAESTRO_SELECTOR_REGEX_REASONS = {
  // The selector pattern exceeds 256 characters or needs backreferences or lookaround.
  unsafe: { reason: 'maestro_selector_regex_unsafe' },
} as const satisfies ReasonTable<'maestro selector regex'>;

const REGEX_SYNTAX = new Set(String.raw`^$\.*+?()[]{}|`);
const MAX_PATTERN_LENGTH = 256;
const LINE_TERMINATOR_RUN = /\r\n|[\r\u2028\u2029]/g;
// A pattern names terminators raw or as `\r`/`\u2028` escapes; `\\` keeps an escaped backslash intact.
const PATTERN_TERMINATOR = /\\\\|\\r\\n|\\r|\\u202[89]|\r\n|[\r\u2028\u2029]/g;
// Same matches as JavaScript RegExp `^(?:pattern)$` with the `ims` flags.
const MAESTRO_REGEX_FLAGS = RE2JS.CASE_INSENSITIVE | RE2JS.MULTILINE | RE2JS.DOTALL;

export type MaestroTextMatcher = (value: string) => boolean;

/** Compiles a Maestro selector value to a linear-time matcher, or throws `maestro_selector_regex_unsafe`. */
export function compileMaestroRegex(pattern: string): MaestroTextMatcher {
  const literal = pattern.toLocaleLowerCase();
  // Values are normalized to `\n`, so the pattern must name `\n` for its terminators too.
  const normalized = pattern.replace(PATTERN_TERMINATOR, (match) =>
    match === String.raw`\\` ? match : '\n',
  );
  const anchored = `^(?:${normalized})$`;
  if (![...pattern].some((character) => REGEX_SYNTAX.has(character))) {
    // Matches a whole line, like `^`/`$` under the multiline flag.
    const wanted = normalized.toLocaleLowerCase();
    return (value) => {
      const lowered = value.toLocaleLowerCase().replace(LINE_TERMINATOR_RUN, '\n');
      return `\n${lowered}\n`.includes(`\n${wanted}\n`);
    };
  }
  try {
    new RegExp(anchored, 'ims');
  } catch {
    return (value) => value.toLocaleLowerCase() === literal;
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    unsafeMaestroRegex({
      limit: 'pattern_length',
      patternLength: pattern.length,
      maxPatternLength: MAX_PATTERN_LENGTH,
    });
  }
  let regex: RE2JS;
  try {
    regex = RE2JS.compile(RE2JS.translateRegExp(anchored), MAESTRO_REGEX_FLAGS);
  } catch {
    unsafeMaestroRegex({ limit: 'syntax' });
  }
  // RE2 anchors on `\n` only; JavaScript also breaks lines at `\r`, U+2028, and U+2029.
  return (value) => regex.test(value.replace(LINE_TERMINATOR_RUN, '\n'));
}

function unsafeMaestroRegex(
  limit:
    | { limit: 'pattern_length'; patternLength: number; maxPatternLength: number }
    | { limit: 'syntax' },
): never {
  throw new AppError(
    'INVALID_ARGS',
    limit.limit === 'syntax'
      ? 'Maestro selector regular expression uses syntax the linear-time engine does not support (for example backreferences or lookaround).'
      : `Maestro selector regular expression is longer than ${MAX_PATTERN_LENGTH} characters.`,
    {
      reason: MAESTRO_SELECTOR_REGEX_REASONS.unsafe.reason,
      retriable: false,
      ...limit,
    },
  );
}

export function isUnsafeMaestroRegexError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === MAESTRO_SELECTOR_REGEX_REASONS.unsafe.reason
  );
}

export function maestroPatternForLiteralId(id: string): string | null {
  let literalLength = 0;
  const pattern = id.replaceAll(/\$\{[^{}]*\}|./gs, (part) => {
    if (part.startsWith('${')) return part;
    const escaped = REGEX_SYNTAX.has(part) ? `\\${part}` : part;
    literalLength += escaped.length;
    return escaped;
  });
  return pattern !== id && literalLength > MAX_PATTERN_LENGTH ? null : pattern;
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
