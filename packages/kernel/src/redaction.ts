const SENSITIVE_KEY_RE =
  /(token|secret|password|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|user[_-]?code|device[_-]?code|refresh[_-]?credential)/i;
const SECRET_TOKEN_RE =
  /\b(?:bearer\s+[a-z0-9._-]+|adc_(?:agent|live|refresh|cli)_[a-z0-9._-]+)\b/gi;
const SENSITIVE_ASSIGNMENT_RE =
  /\b([a-z0-9_-]*(?:api[_-]?key|token|secret|password|user[_-]?code|device[_-]?code|refresh[_-]?credential)[a-z0-9_-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const REDACTED_STRING_MAX_LENGTH = 400;
const REDACTED_STDERR_MAX_LENGTH = 8192;
/** Tool-authored recovery prose keeps the head of the final hint inside a bounded diagnostic. */
const REDACTED_HINT_MAX_LENGTH = 8192;
const TRUNCATION_SUFFIX = '...<truncated>';

export function redactDiagnosticData<T>(input: T): T {
  return redactValue(input, {
    ancestors: new WeakSet(),
    clones: new WeakMap(),
    circularMarks: 0,
  }) as T;
}

/** Sanitizes an untrusted structured cause before it crosses a process or client boundary. */
export function sanitizeErrorCause(cause: unknown): { message: string; code?: string } | undefined {
  if (!cause || typeof cause !== 'object') return undefined;
  const candidate = cause as { message?: unknown; code?: unknown };
  if (typeof candidate.message !== 'string' || candidate.message.length === 0) return undefined;
  return redactDiagnosticData({
    message: candidate.message,
    ...(typeof candidate.code === 'string' && candidate.code.length > 0
      ? { code: candidate.code }
      : {}),
  });
}

/**
 * `ancestors` holds only the current path, so a shared non-cyclic reference is copied, not marked.
 * An object's redacted clone never depends on the key it sits under (`keyHint` only bounds strings),
 * so `clones` reuses a finished clone instead of redacting a shared subtree once per path. A clone
 * that contains a `[Circular]` mark depends on the path it was reached by and is not reused.
 */
type RedactionTraversal = {
  ancestors: WeakSet<object>;
  clones: WeakMap<object, unknown>;
  circularMarks: number;
};

function redactValue(value: unknown, traversal: RedactionTraversal, keyHint?: string): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, keyHint);
  if (typeof value !== 'object') return value;

  if (traversal.clones.has(value)) return traversal.clones.get(value);
  if (traversal.ancestors.has(value)) {
    traversal.circularMarks += 1;
    return '[Circular]';
  }
  const marksBefore = traversal.circularMarks;
  traversal.ancestors.add(value);
  try {
    const clone = redactObject(value, traversal);
    if (traversal.circularMarks === marksBefore) traversal.clones.set(value, clone);
    return clone;
  } finally {
    traversal.ancestors.delete(value);
  }
}

function redactObject(value: object, traversal: RedactionTraversal): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, traversal));
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : redactValue(entry, traversal, key);
  }
  return output;
}

function redactString(value: string, keyHint?: string): string {
  const trimmed = value.trim();
  if (!trimmed) return boundRedactedString(value, keyHint);
  if (keyHint && SENSITIVE_KEY_RE.test(keyHint)) return '[REDACTED]';
  let output = redactUrls(trimmed);
  output = output.replace(SECRET_TOKEN_RE, '[REDACTED]');
  output = output.replace(
    SENSITIVE_ASSIGNMENT_RE,
    (match, key: string, separator: string, rawValue: string, offset: number, input: string) => {
      if (isSafeSetupUrlAssignment({ key, separator, rawValue, offset, input })) return match;
      if (isDocumentedTokenPlaceholder(rawValue)) return match;
      return `${key}${separator}[REDACTED]`;
    },
  );
  return boundRedactedString(output, keyHint);
}

function boundRedactedString(value: string, keyHint?: string): string {
  if (keyHint === 'stderr') {
    if (value.length <= REDACTED_STDERR_MAX_LENGTH) return value;
    const marker = `\n${TRUNCATION_SUFFIX}\n`;
    const retainedLength = REDACTED_STDERR_MAX_LENGTH - marker.length;
    const headLength = Math.ceil(retainedLength / 2);
    return `${value.slice(0, headLength)}${marker}${value.slice(-(retainedLength - headLength))}`;
  }
  // `hint` is tool-authored recovery prose: the 400-character payload cap would hide the step the
  // caller must take next, so it keeps a larger budget instead of passing through unbounded.
  const maxLength = keyHint === 'hint' ? REDACTED_HINT_MAX_LENGTH : REDACTED_STRING_MAX_LENGTH;
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function redactUrls(value: string): string {
  return value.replace(URL_RE, (url) => redactUrl(url) ?? url);
}

/** Finds credentials that are recognizable by shape alone: bearer tokens and agent-device `adc_` tokens. */
export function matchSecretTokens(text: string): Iterable<RegExpExecArray> {
  return text.matchAll(SECRET_TOKEN_RE);
}

function isDocumentedTokenPlaceholder(value: string): boolean {
  return /^adc_(?:agent|live|refresh|cli)_\.\.\.$/i.test(value);
}

function isSafeSetupUrlAssignment(options: {
  key: string;
  separator: string;
  rawValue: string;
  offset: number;
  input: string;
}): boolean {
  if (options.key.toLowerCase() !== 'token') return false;
  if (!options.separator.includes(':')) return false;
  try {
    const url = new URL(options.rawValue);
    if (url.pathname.replace(/\/+$/, '') !== '/api-keys') return false;
    return /(?:^|\b)(?:service\/)?api\s+$/i.test(options.input.slice(0, options.offset));
  } catch {
    return false;
  }
}

function redactUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.search) parsed.search = '?REDACTED';
    if (parsed.username || parsed.password) {
      parsed.username = 'REDACTED';
      parsed.password = 'REDACTED';
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

// Terminal-safe output: text the CLI writes can name values a peer or a device chose (paths, labels,
// messages), so C0, DEL and C1 characters are shown as escapes instead of reaching the terminal raw.

/** C0 except newline and tab, DEL, and C1. Newline and tab are layout; every other one is escaped. */
function isEscapedControl(code: number): boolean {
  return (code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
}

/** Replaces each character `escape` matches with its `render`ing, returning the input itself when none does. */
function replaceCodes(
  text: string,
  escape: (code: number) => boolean,
  render: (code: number) => string,
): string {
  let out = '';
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (!escape(code)) continue;
    out += text.slice(start, index) + render(code);
    start = index + 1;
  }
  return start === 0 ? text : out + text.slice(start);
}

/**
 * Text with C0 (except newline and tab), DEL and C1 characters shown as `\u00NN`. That is a JSON string escape too, so
 * JSON text written through it still parses to the exact values. Text with nothing to escape is returned as is.
 */
export function escapeTerminalText(text: string): string {
  return replaceCodes(text, isEscapedControl, (code) => `\\u${code.toString(16).padStart(4, '0')}`);
}

// --- Escaped-text reading -----------------------------------------------------------------------
//
// Log and diagnostic text can spell a secret with escapes a pattern cannot match directly, as in
// `token\u003dSECRET`. Reading the text with each layer of escaping undone lets a pattern match
// the value it spells, while every mask still covers a stretch of the text as it arrived.

/** An escape of JSON, JavaScript, a URL or HTML that can spell a quote, a separator or a letter. */
const ESCAPE =
  /\\u([0-9a-f]{4})|\\x([0-9a-f]{2})|%([0-9a-f]{2})|&#x([0-9a-f]{1,4});|&#(\d{1,4});|&(quot|apos|amp|lt|gt);|\\([\s\S])/gi;
const NAMED_ESCAPES: Readonly<Record<string, string>> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  quot: '"',
  apos: "'",
  amp: '&',
  lt: '<',
  gt: '>',
};
/** More layers of escaping than a capped head can hold, since each one doubles the backslashes before a quote. */
const MAX_ESCAPE_LAYERS = 16;

/** A credential and the words that introduce it: `start` is where those words start, and `hidden` to `end` is
 * the stretch that is not shown, with `shown` in its place. */
export type RedactionMask = Readonly<{ start: number; hidden: number; end: number; shown: string }>;

/** The text with some layers of escaping undone, and where in the original each of its characters starts. */
export type EscapedReading = Readonly<{ text: string; originalAt: (index: number) => number }>;

/** The text as it arrived, then with one more layer of escaping undone each time, until none is left. */
export function* escapedReadings(text: string): Generator<EscapedReading> {
  let reading: EscapedReading = { text, originalAt: (index) => index };
  yield reading;
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    const next = unescaped(reading);
    if (next.text === reading.text) return;
    reading = next;
    yield reading;
  }
}

function unescaped({ text, originalAt }: EscapedReading): EscapedReading {
  let plain = '';
  let cursor = 0;
  const starts: number[] = [];
  const keepTo = (end: number) => {
    plain += text.slice(cursor, end);
    for (let index = cursor; index < end; index += 1) starts.push(originalAt(index));
  };
  for (const match of text.matchAll(ESCAPE)) {
    keepTo(match.index);
    plain += escapedChar(match);
    starts.push(originalAt(match.index));
    cursor = match.index + match[0].length;
  }
  keepTo(text.length);
  const end = originalAt(text.length);
  return { text: plain, originalAt: (index) => starts[index] ?? end };
}

/** The one character an escape spells. A backslash before any other character spells that character. */
function escapedChar(match: RegExpExecArray): string {
  const [, unicode, hex, percent, entityHex, entityDecimal, entity, char = ''] = match;
  const digits = unicode ?? hex ?? percent ?? entityHex;
  if (digits !== undefined) return String.fromCharCode(Number.parseInt(digits, 16));
  if (entityDecimal !== undefined) return String.fromCharCode(Number(entityDecimal));
  const name = entity?.toLowerCase() ?? char;
  return NAMED_ESCAPES[name] ?? name;
}

/**
 * The text with every masked stretch replaced. Masks that overlap hide all they cover, shown as the one that
 * starts first; of two that start together, the one listed first.
 */
export function applyRedactionMasks(text: string, masks: readonly RedactionMask[]): string {
  let output = '';
  let cursor = 0;
  for (const { start, hidden, end, shown } of [...masks].sort(
    (left, right) => left.start - right.start,
  )) {
    if (start >= cursor) output += `${text.slice(cursor, hidden)}${shown}`;
    cursor = Math.max(cursor, end);
  }
  return `${output}${text.slice(cursor)}`;
}

const ESCAPED_TEXT_REDACTED = '[REDACTED]';

/**
 * Every mask the configured `patterns` place on the text, reading each layer of escaping the text
 * may hold, so a pattern matches a value it spells with an escape too. Each pattern must be
 * global. A zero-length match allocates no mask, so a rule that can match empty cannot flood the
 * text; the nonempty matches of that same rule still redact. A mask covers the stretch of the
 * original text the match spells. Callers combine, translate, and apply these masks themselves so
 * one text receives one coherent set of coverage.
 */
export function collectRedactionMasks(text: string, patterns: readonly RegExp[]): RedactionMask[] {
  const masks: RedactionMask[] = [];
  for (const reading of escapedReadings(text)) {
    for (const pattern of patterns) {
      for (const match of reading.text.matchAll(pattern)) {
        if (match[0].length === 0) continue;
        const start = reading.originalAt(match.index);
        masks.push({
          start,
          hidden: start,
          end: reading.originalAt(match.index + match[0].length),
          shown: ESCAPED_TEXT_REDACTED,
        });
      }
    }
  }
  return masks;
}

/** The text with every match of the configured `patterns` replaced, read through its escapes. */
export function redactEscapedText(text: string, patterns: readonly RegExp[]): string {
  return applyRedactionMasks(text, collectRedactionMasks(text, patterns));
}
