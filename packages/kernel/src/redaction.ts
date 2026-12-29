const SENSITIVE_KEY_RE =
  /(token|secret|password|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|user[_-]?code|device[_-]?code|refresh[_-]?credential)/i;
const SECRET_TOKEN_RE =
  /\b(?:bearer\s+[a-z0-9._-]+|adc_(?:agent|live|refresh|cli)_[a-z0-9._-]+)\b/gi;
const FIRST_PARTY_TOKEN_RE = /adc_(?:agent|live|refresh|cli)_[a-z0-9._-]/i;
/** The names of environment variables that hold an agent-device credential. */
export const CREDENTIAL_VARIABLE_RE = /^AGENT_DEVICE_\w*(?:KEY|TOKEN|SECRET|PASSWORD)$/;
const SENSITIVE_ASSIGNMENT_RE =
  /\b([a-z0-9_-]*(?:api[_-]?key|token|secret|password|user[_-]?code|device[_-]?code|refresh[_-]?credential)[a-z0-9_-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const REDACTED_STRING_MAX_LENGTH = 400;
const REDACTED_STDERR_MAX_LENGTH = 8192;
/** Tool-authored recovery prose keeps the head of the final hint inside a bounded diagnostic. */
const REDACTED_HINT_MAX_LENGTH = 8192;
const TRUNCATION_SUFFIX = '...<truncated>';

/** Whether the text contains an agent-device token or one of these credentials. */
export function containsCredential(text: string, held: Iterable<string | undefined>): boolean {
  if (FIRST_PARTY_TOKEN_RE.test(text)) return true;
  return [...held].some((value) => value?.trim() && text.includes(value.trim()));
}

/** A shorter value also matches ordinary output, such as a line number, so it is not hidden. */
export const MIN_HIDDEN_LENGTH = 8;

/**
 * Each line of the values that are long enough to hide, because output can repeat only one line. A
 * short line with punctuation only, such as `{`, is no secret unless the whole value is like that.
 */
export function linesToHide(values: Iterable<string>): string[] {
  const readable = /[\p{L}\p{N}]/u;
  return [...values]
    .filter((value) => value.trim().length >= MIN_HIDDEN_LENGTH)
    .flatMap((value) =>
      value
        .split(/[\r\n]+/)
        .map((line) => line.trim())
        .filter(
          (line) =>
            line.length >= MIN_HIDDEN_LENGTH || readable.test(line) || !readable.test(value),
        ),
    )
    .filter(Boolean);
}

function findLiteral(text: string, literal: string): [start: number, end: number][] {
  const found: [number, number][] = [];
  if (!literal) return found;
  for (let at = text.indexOf(literal); at !== -1; at = text.indexOf(literal, at + 1)) {
    const last = found.at(-1);
    // A value that repeats itself also matches inside its own match.
    if (last && at <= last[1]) last[1] = at + literal.length;
    else found.push([at, at + literal.length]);
  }
  return found;
}

/**
 * Hides every literal, also with backslash escapes or a `\0` record end inside it. It finds all
 * matches in the original text, so one literal cannot break up another.
 */
export function hideLiterals(text: string, literals: Iterable<string>): string {
  const ignored = /[\0\\]/g;
  const plain = text.replace(ignored, '');
  const positions = new Uint32Array(text.length);
  for (let i = 0, kept = 0; i < text.length; i++) {
    positions[kept] = i;
    if (text[i] === plain[kept]) kept++;
  }
  const ranges = [...literals].flatMap((literal) => [
    ...findLiteral(text, literal),
    ...findLiteral(plain, literal.replace(ignored, '')).map(
      ([start, end]) => [positions[start]!, positions[end - 1]! + 1] as const,
    ),
  ]);
  let output = '';
  let position = 0;
  for (const [start, end] of ranges.sort(([left], [right]) => left - right)) {
    if (start >= position) output += `${text.slice(position, start)}[redacted]`;
    position = Math.max(position, end);
  }
  return output + text.slice(position);
}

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
