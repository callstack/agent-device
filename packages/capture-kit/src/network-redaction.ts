import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { NetworkProviderEntry } from '@agent-device/contracts/network-runtime';

const REDACTED = '[REDACTED]';
const TRUNCATION_SUFFIX = '...<truncated>';
/**
 * How far past the payload cap a field is redacted before it is cut, so a secret that straddles the cut is
 * matched whole. It also bounds what every pattern below reads, which keeps their cost linear in the cap.
 */
const REDACTION_MARGIN_CHARS = 512;

/** The secret words `@agent-device/kernel/redaction` names, and the ones network traffic adds. */
const SECRET_WORD = String.raw`authorization|cookie|token|secret|password|passwd|credential|signature|api[-_]?key|access[-_]?key|private[-_]?key|user[-_]?code|device[-_]?code`;
/** A field name that holds a secret: one containing a secret word, or the bare `key` and `sig` of signed URLs. */
const SECRET_KEY = new RegExp(String.raw`(?:${SECRET_WORD})|^(?:key|sig)$`, 'i');
const URL_LIKE = /\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi;
/** A value in double or single quotes, which may hold escapes or lack its closing quote. */
const QUOTED_VALUE = String.raw`"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?`;
/**
 * The closing quote of a quoted key and its colon, read even when the text around it does not parse. The key
 * is read back from its closing quote, so a key of any length is found and each character is read once.
 */
const QUOTED_KEY_END = /(["'])\s*:\s*/g;
const QUOTED_FIELD_VALUE = new RegExp(String.raw`${QUOTED_VALUE}|[^\s"',}\]]+`, 'y');
/** A JSON escape in a key, so a key such as `pass\u0077ord` is read as the word it spells. */
const KEY_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g;
const BEARER_TOKEN = /\b(Bearer\s+)[^\s",;]+/gi;
/** An authorization value runs to the end of its line, whatever its scheme and however it is quoted. */
const AUTHORIZATION_VALUE = /(authorization\s*[:=](?!\s*\[REDACTED\])\s*)[^\r\n]+/gi;
/**
 * A whole unquoted key and its separator. It starts only where a key starts, so a run of secret words is read
 * once, and the value after a key that is not secret is left to be scanned for keys of its own.
 */
const ASSIGNMENT_KEY = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)\s*[:=](?!\s*\[REDACTED\])\s*/g;
const ASSIGNMENT_VALUE = new RegExp(String.raw`${QUOTED_VALUE}|[^\s,;&"']+`, 'y');
/** Starts only where a run of token characters starts, so a long run is read once rather than once per boundary. */
const JWT_LIKE =
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
const BYTE_ORDER_MARK = String.fromCodePoint(0xfe_ff);
/** How deep a parsed payload is walked; anything deeper is cut, so a hostile nesting cannot exhaust the stack. */
const MAX_JSON_DEPTH = 64;
/** The longest payload parsed as JSON; a longer one is redacted as text from its head. */
const MAX_PARSED_PAYLOAD_CHARS = 256 * 1024;

/**
 * Redacts the credentials a network log line can carry: secret assignments and authorization values,
 * quoted secret fields, bearer tokens, JWT-like values, secret URL parameters, and URL user info.
 */
export function redactNetworkLogText(text: string): string {
  const fieldsRedacted = redactSecretQuotedFields(
    text.replaceAll(URL_LIKE, (url) => redactNetworkUrl(url) ?? url),
  )
    .replaceAll(BEARER_TOKEN, `$1${REDACTED}`)
    .replaceAll(AUTHORIZATION_VALUE, `$1${REDACTED}`);
  return redactSecretAssignments(fieldsRedacted).replaceAll(JWT_LIKE, REDACTED);
}

/** Replaces the value after each secret quoted key, keeping the value's quotes. */
function redactSecretQuotedFields(text: string): string {
  let output = '';
  let cursor = 0;
  for (const match of text.matchAll(QUOTED_KEY_END)) {
    if (match.index < cursor || isEscaped(text, match.index)) continue;
    const key = quotedKeyBefore(text, match.index);
    if (key === undefined || !SECRET_KEY.test(decodeKeyEscapes(key))) continue;
    const valueStart = match.index + match[0].length;
    QUOTED_FIELD_VALUE.lastIndex = valueStart;
    const value = QUOTED_FIELD_VALUE.exec(text)?.[0];
    if (value === undefined) continue;
    output += `${text.slice(cursor, valueStart)}${redactedValue(value)}`;
    cursor = valueEnd(text, valueStart, value);
  }
  return `${output}${text.slice(cursor)}`;
}

/**
 * The key a closing quote ends: the text back to its unescaped opening quote on the same line. The read
 * stops at the nearest unescaped quote of the same kind, and every closing quote is one, so no character is
 * read for two keys.
 */
function quotedKeyBefore(text: string, close: number): string | undefined {
  const quote = text[close];
  for (let index = close - 1; index >= 0; index -= 1) {
    const char = text[index];
    if (char === '\n') return undefined;
    if (char === quote && !isEscaped(text, index)) {
      return index + 1 < close ? text.slice(index + 1, close) : undefined;
    }
  }
  return undefined;
}

/** Whether an odd run of backslashes comes right before the character. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let at = index - 1; at >= 0 && text[at] === '\\'; at -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function decodeKeyEscapes(key: string): string {
  return key.replaceAll(KEY_ESCAPE, (_escape, hex: string | undefined, char: string | undefined) =>
    hex === undefined ? (char ?? '') : String.fromCodePoint(Number.parseInt(hex, 16)),
  );
}

/** Replaces the value after each secret unquoted key, keeping the value's quotes. */
function redactSecretAssignments(text: string): string {
  let output = '';
  let cursor = 0;
  for (const match of text.matchAll(ASSIGNMENT_KEY)) {
    if (match.index < cursor || !SECRET_KEY.test(match[1] ?? '')) continue;
    const valueStart = match.index + match[0].length;
    ASSIGNMENT_VALUE.lastIndex = valueStart;
    const value = ASSIGNMENT_VALUE.exec(text)?.[0];
    if (value === undefined) continue;
    output += `${text.slice(cursor, valueStart)}${redactedValue(value)}`;
    cursor = valueEnd(text, valueStart, value);
  }
  return `${output}${text.slice(cursor)}`;
}

function redactedValue(value: string): string {
  const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
  return `${quote}${REDACTED}${quote}`;
}

/**
 * Where a matched value ends. A value that opens an object or array runs to its closing bracket, or to the
 * end of the text when the text was cut before it, so none of its nested fields is shown.
 */
function valueEnd(text: string, start: number, matched: string): number {
  const matchedEnd = start + matched.length;
  const opener = text[start];
  return opener === '{' || opener === '['
    ? Math.max(bracketedEnd(text, start), matchedEnd)
    : matchedEnd;
}

/** A closer that does not match the innermost opener ends nothing, so the value runs on past it. */
function bracketedEnd(text: string, start: number): number {
  const closers: string[] = [];
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'") {
      index = quotedEnd(text, index) - 1;
    } else if (char === '{' || char === '[') {
      closers.push(char === '{' ? '}' : ']');
    } else if (char === closers.at(-1)) {
      closers.pop();
      if (closers.length === 0) return index + 1;
    }
  }
  return text.length;
}

function quotedEnd(text: string, start: number): number {
  const quote = text[start];
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === quote) return index + 1;
  }
  return text.length;
}

/** The URL with secret query parameters and user info redacted, or nothing when it does not parse. */
function redactNetworkUrl(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed) return undefined;
  let redacted = false;
  for (const key of new Set(parsed.searchParams.keys())) {
    if (!SECRET_KEY.test(key)) continue;
    parsed.searchParams.set(key, REDACTED);
    redacted = true;
  }
  if (parsed.username || parsed.password) {
    parsed.username = 'REDACTED';
    parsed.password = 'REDACTED';
    redacted = true;
  }
  return redacted ? parsed.toString().replaceAll(encodeURIComponent(REDACTED), REDACTED) : url;
}

export type NetworkProviderEntryProjection = Readonly<{
  include: NetworkIncludeMode;
  maxPayloadChars: number;
}>;

/**
 * One provider network entry as `network dump` may show it: headers and bodies only when `include`
 * asks for them, every text field redacted, and each payload cut to `maxPayloadChars`.
 */
export function projectNetworkProviderEntry(
  entry: NetworkProviderEntry,
  projection: NetworkProviderEntryProjection,
): NetworkProviderEntry {
  const { include, maxPayloadChars } = projection;
  const headers = include === 'headers' || include === 'all';
  const bodies = include === 'body' || include === 'all';
  const text = (value: string) => capRedacted(value, maxPayloadChars, redactNetworkLogText);
  const payload = (value: string) =>
    capRedacted(value, maxPayloadChars, (head) =>
      redactNetworkPayload(value, head, maxPayloadChars),
    );
  const headerMap = (value: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(value).map(([name, headerValue]) => [
        name,
        SECRET_KEY.test(name) ? REDACTED : text(headerValue),
      ]),
    );
  const headerField = (value: Readonly<Record<string, string>> | undefined) =>
    headers ? mapDefined(value, headerMap) : undefined;
  const bodyField = (value: string | undefined) =>
    bodies ? mapDefined(value, payload) : undefined;
  return definedFields({
    timestamp: entry.timestamp,
    method: entry.method,
    url: mapDefined(entry.url, text),
    status: entry.status,
    durationMs: entry.durationMs,
    requestHeaders: headerField(entry.requestHeaders),
    responseHeaders: headerField(entry.responseHeaders),
    requestBody: bodyField(entry.requestBody),
    responseBody: bodyField(entry.responseBody),
    metadata: mapDefined(
      entry.metadata,
      (metadata) =>
        redactStructured(metadata, maxPayloadChars, 0, {
          remaining: Number.POSITIVE_INFINITY,
        }) as Readonly<Record<string, unknown>>,
    ),
  });
}

function mapDefined<T, R>(value: T | undefined, map: (value: T) => R): R | undefined {
  return value === undefined ? undefined : map(value);
}

/** The entry without the fields it has no value for, so an omitted field is absent rather than undefined. */
function definedFields(fields: NetworkProviderEntry): NetworkProviderEntry {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/**
 * Redacts the head of a value that reaches past the cap and cuts the result to the cap. Only that head is
 * ever read, and the suffix marks any value the cap shortened.
 */
function capRedacted(value: string, max: number, redact: (head: string) => string): string {
  const head = value.slice(0, max + REDACTION_MARGIN_CHARS);
  const redacted = redact(head);
  return value.length > max || redacted.length > max
    ? `${redacted.slice(0, max)}${TRUNCATION_SUFFIX}`
    : redacted;
}

/**
 * A payload that parses as JSON is redacted field by field, so a secret key hides its whole value however
 * long the payload is. Any other payload is redacted as text from its head.
 */
function redactNetworkPayload(whole: string, head: string, max: number): string {
  if (whole.length > MAX_PARSED_PAYLOAD_CHARS) return redactNetworkLogText(head);
  let parsed: unknown;
  try {
    parsed = JSON.parse(whole.startsWith(BYTE_ORDER_MARK) ? whole.slice(1) : whole);
  } catch {
    return redactNetworkLogText(head);
  }
  return JSON.stringify(redactStructured(parsed, max, 0, { remaining: max }));
}

/**
 * How many characters of serialized output the walk may still produce before it reaches the cap. Each field
 * draws down no more than it adds to the output, so a field reached after the budget is spent lies past the
 * cap, and it is dropped without being redacted. A value that is not cut to the cap has no limit.
 */
type OutputBudget = { remaining: number };

function redactStructured(
  value: unknown,
  max: number,
  depth: number,
  budget: OutputBudget,
): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'string')) return value;
  if (budget.remaining <= 0 || depth >= MAX_JSON_DEPTH) return TRUNCATION_SUFFIX;
  if (typeof value === 'string')
    return drawDown(budget, capRedacted(value, max, redactNetworkLogText));
  if (Array.isArray(value)) {
    return mapWithinBudget(value, budget, (entry) =>
      redactStructured(entry, max, depth + 1, budget),
    );
  }
  return Object.fromEntries(
    mapWithinBudget(ownEntries(value), budget, ([key, entry]) => [
      drawDown(budget, capRedacted(key, max, redactNetworkLogText)),
      SECRET_KEY.test(key)
        ? drawDown(budget, REDACTED)
        : redactStructured(entry, max, depth + 1, budget),
    ]),
  );
}

/** Maps entries in order until the budget is spent; the entries after that lie past the cap. */
function mapWithinBudget<T, R>(
  entries: Iterable<T>,
  budget: OutputBudget,
  map: (entry: T) => R,
): R[] {
  const mapped: R[] = [];
  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    mapped.push(map(entry));
  }
  return mapped;
}

/** An object's own entries, read one at a time so a walk that stops early does not list every key. */
function* ownEntries(value: object): Generator<[string, unknown]> {
  for (const key in value) {
    if (Object.hasOwn(value, key)) yield [key, (value as Record<string, unknown>)[key]];
  }
}

/** Spends a string's serialized length, its two quotes included, from the budget. */
function drawDown(budget: OutputBudget, value: string): string {
  budget.remaining -= value.length + 2;
  return value;
}
