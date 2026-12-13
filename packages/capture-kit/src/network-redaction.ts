import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { NetworkProviderEntry } from '@agent-device/contracts/network-runtime';
import { matchSecretTokens } from '@agent-device/kernel/redaction';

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
/** An apostrophe inside a word. One before a separator closes a string instead. */
const INNER_APOSTROPHE = String.raw`'(?![\s,;:)}\]]|$)`;
/**
 * The scheme and slashes that open an absolute URL, whatever the scheme. It starts only where a run of scheme
 * characters starts, so a long run is read once.
 */
const URL_START = /(?<![A-Za-z0-9+.-])[0-9+.-]*([A-Za-z][A-Za-z0-9+.-]*:\/+)/g;
/** Everything an authority may hold, apostrophes included, so user info is read whole. */
const URL_AUTHORITY = /[^\s/?#"<>]*/y;
/** The parts of a URL after its user info, in text where an apostrophe is a URL character like any other. */
const URL_PARTS = urlParts((delimiters) => String.raw`[^\s"<>${delimiters}]*`);
/**
 * The same parts inside a single-quoted string, up to the apostrophe that closes it: one before a space or the
 * end, or before punctuation that a space, a quote or the end follows. Any other is read as part of the URL.
 */
const QUOTED_URL_PARTS = urlParts((delimiters) => {
  const chars = String.raw`[^\s"'<>${delimiters}]*`;
  return String.raw`${chars}(?:'(?!\s|$|[.,;:!(){}[\]]+(?:[\s"']|$))${chars})*`;
});
/**
 * The apostrophes that open a string, in the first group, and those that may close one. One opens a string
 * where a value can start, after a Python prefix such as `b` or not. One inside a word does neither.
 */
const STRING_QUOTE =
  /((?<=(?:^|[\s"([{,:;=<>|])[bfru]{0,2})'(?![\s,;:)}\]']|$))|(?<!\w)'|'(?!\w)/gi;
/** The masks the kernel's `redactUrl` shows for user info and a query. */
const REDACTED_USER_INFO = 'REDACTED:REDACTED@';
const REDACTED_QUERY = '?REDACTED';
/** A value in double or single quotes, which may hold escapes or lack its closing quote. */
const QUOTED_VALUE = String.raw`"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?`;
/**
 * The closing quote of a quoted key and its colon, read even when the text around it does not parse. The key
 * is read back from its closing quote, so a key of any length is found and each character is read once.
 */
const QUOTED_KEY_END = /(["'])\s*:\s*/g;
const QUOTED_FIELD_VALUE = new RegExp(String.raw`${QUOTED_VALUE}|[^\s"',}\]]+`, 'y');
/** A JSON escape, so a key such as `pass\u0077ord` is read as the word it spells. */
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g;
const ESCAPED_CONTROLS: Readonly<Record<string, string>> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};
/** More layers of escaping than a capped head can hold, since each one doubles the backslashes before a quote. */
const MAX_ESCAPE_LAYERS = 16;
/**
 * A bearer credential to its last character. It leaves a URL, a quote that closes the string it is in, and the
 * scheme of another bearer credential, which is matched on its own.
 */
const BEARER_TOKEN = new RegExp(
  String.raw`\b(Bearer\s+)(?![A-Za-z][A-Za-z0-9+.-]*:\/\/)(?:(?!\bBearer\s)(?:[^\s"',;]|${INNER_APOSTROPHE}))+`,
  'gi',
);
/** An authorization value runs to the end of its line, whatever its scheme and however it is quoted. */
const AUTHORIZATION_VALUE = /(authorization\s*[:=]\s*)[^\r\n]+/gi;
/**
 * A whole unquoted key and its separator. It starts only where a key starts, so a run of secret words is read
 * once, and the value after a key that is not secret is left to be scanned for keys of its own.
 */
const ASSIGNMENT_KEY = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)\s*[:=]\s*/g;
/**
 * A quoted value, or an unquoted one that runs to the next ampersand or space, so a form value holding an
 * apostrophe, a comma or a semicolon is hidden whole.
 */
const ASSIGNMENT_VALUE = new RegExp(String.raw`${QUOTED_VALUE}|[^\s&]+`, 'y');
/** Starts only where a run of token characters starts, so a long run is read once rather than once per boundary. */
const JWT_LIKE =
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
const BYTE_ORDER_MARK = String.fromCodePoint(0xfe_ff);
/** How deep a parsed payload is walked; anything deeper is cut, so a hostile nesting cannot exhaust the stack. */
const MAX_JSON_DEPTH = 64;
/** The longest payload parsed as JSON; a longer one is redacted as text from its head. */
const MAX_PARSED_PAYLOAD_CHARS = 256 * 1024;

/**
 * A credential and the words that introduce it: `start` is where those words start, and `hidden` to `end` is
 * the stretch that is not shown, with `shown` in its place.
 */
type Mask = Readonly<{ start: number; hidden: number; end: number; shown: string }>;

/** The text with some layers of escaping undone, and where in the original each of its characters starts. */
type Reading = Readonly<{ text: string; originalAt: (index: number) => number }>;

/**
 * Redacts the credentials a network log line can carry: secret assignments and authorization values,
 * quoted secret fields, bearer, `adc_` and JWT-like tokens, and the query and user info of absolute URLs.
 * `cut` says the text is the head of a longer value, so a URL that reaches its end may continue past it.
 * Every rule reads the text as it arrived, so none can remove the quote, key or scheme another one needs. It
 * also reads the text with each layer of escaping undone, so JSON held as a string inside other JSON hides
 * what it would hide on its own. Every mask covers a stretch of the original text.
 */
export function redactNetworkLogText(text: string, cut = false): string {
  const masks: Mask[] = [];
  for (const reading of readings(text)) {
    for (const { start, hidden, end, shown } of networkMasks(reading.text, cut)) {
      masks.push({
        start: reading.originalAt(start),
        hidden: reading.originalAt(hidden),
        end: reading.originalAt(end),
        shown,
      });
    }
  }
  return applyMasks(text, masks);
}

/** The text as it arrived, then with one more layer of escaping undone each time, until none is left. */
function* readings(text: string): Generator<Reading> {
  let reading: Reading = { text, originalAt: (index) => index };
  yield reading;
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    const next = unescaped(reading);
    if (next.text === reading.text) return;
    reading = next;
    yield reading;
  }
}

function unescaped({ text, originalAt }: Reading): Reading {
  let plain = '';
  let cursor = 0;
  const starts: number[] = [];
  const keepTo = (end: number) => {
    plain += text.slice(cursor, end);
    for (let index = cursor; index < end; index += 1) starts.push(originalAt(index));
  };
  for (const match of text.matchAll(JSON_ESCAPE)) {
    keepTo(match.index);
    plain += escapedChar(match);
    starts.push(originalAt(match.index));
    cursor = match.index + match[0].length;
  }
  keepTo(text.length);
  const end = originalAt(text.length);
  return { text: plain, originalAt: (index) => starts[index] ?? end };
}

/** The one character a JSON escape spells. An escape JSON does not define spells the character it escapes. */
function escapedChar([, hex, char = '']: RegExpExecArray): string {
  return hex === undefined
    ? (ESCAPED_CONTROLS[char] ?? char)
    : String.fromCharCode(Number.parseInt(hex, 16));
}

function* networkMasks(text: string, cut: boolean): Generator<Mask> {
  yield* secretQuotedFieldMasks(text);
  yield* secretAssignmentMasks(text);
  yield* credentialMasks(text.matchAll(AUTHORIZATION_VALUE));
  yield* credentialMasks(text.matchAll(BEARER_TOKEN));
  yield* credentialMasks(matchSecretTokens(text));
  yield* credentialMasks(text.matchAll(JWT_LIKE));
  yield* networkUrlMasks(text, cut);
}

/**
 * The text with every masked stretch replaced. Masks that overlap hide all they cover, shown as the one that
 * starts first; of two that start together, the one listed first.
 */
function applyMasks(text: string, masks: readonly Mask[]): string {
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

/** Masks each match, leaving its first group, the words that introduce the credential. */
function* credentialMasks(matches: Iterable<RegExpExecArray>): Generator<Mask> {
  for (const match of matches) {
    yield {
      start: match.index,
      hidden: match.index + (match[1]?.length ?? 0),
      end: match.index + match[0].length,
      shown: REDACTED,
    };
  }
}

/** Masks the value after each secret quoted key, keeping the value's quotes. */
function secretQuotedFieldMasks(text: string): Generator<Mask> {
  return secretValueMasks(text, QUOTED_KEY_END, QUOTED_FIELD_VALUE, (match) => {
    if (isEscaped(text, match.index)) return false;
    const key = quotedKeyBefore(text, match.index);
    return key !== undefined && SECRET_KEY.test(decodeKeyEscapes(key));
  });
}

/** Masks the value after each secret unquoted key, keeping the value's quotes. */
function secretAssignmentMasks(text: string): Generator<Mask> {
  return secretValueMasks(text, ASSIGNMENT_KEY, ASSIGNMENT_VALUE, (match) =>
    SECRET_KEY.test(match[1] ?? ''),
  );
}

/**
 * Masks the value after each key `keys` finds and `isSecret` accepts. `values` reads the value where the key
 * ends; one that starts inside a value already masked is skipped, so each character is read for one value.
 */
function* secretValueMasks(
  text: string,
  keys: RegExp,
  values: RegExp,
  isSecret: (match: RegExpExecArray) => boolean,
): Generator<Mask> {
  let cursor = 0;
  for (const match of text.matchAll(keys)) {
    const start = match.index + match[0].length;
    if (start < cursor || !isSecret(match)) continue;
    values.lastIndex = start;
    const value = values.exec(text)?.[0];
    if (value === undefined) continue;
    cursor = valueEnd(text, start, value);
    const quoted = value.startsWith('"') || value.startsWith("'");
    const hidden = quoted ? start + 1 : start;
    const end = quoted && closesQuote(value) ? cursor - 1 : cursor;
    yield { start: hidden, hidden, end, shown: REDACTED };
  }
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
  return unescaped({ text: key, originalAt: (index) => index }).text;
}

/** Whether a quoted value has its closing quote, as one the text cuts does not. */
function closesQuote(value: string): boolean {
  const last = value.length - 1;
  return last > 0 && value[last] === value[0] && !isEscaped(value, last);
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

type UrlParts = Readonly<Record<'host' | 'path' | 'query' | 'rest', RegExp>>;

/** A sticky pattern for each part, from `run`, which matches URL characters up to any of the delimiters. */
function urlParts(run: (delimiters: string) => string): UrlParts {
  const part = (delimiters: string) => new RegExp(run(delimiters), 'y');
  return { host: part('/?#'), path: part('?#'), query: part('#'), rest: part('') };
}

/** Where a run that starts at `start` ends. `run` is sticky and may match nothing. */
function runEnd(text: string, run: RegExp, start: number): number {
  run.lastIndex = start;
  return start + (run.exec(text)?.[0].length ?? 0);
}

/**
 * Masks the user info and the whole query of each absolute URL, and leaves the rest of it as written. A URL
 * nested in another's path is read as one of its own. `cut` says the text may continue past its end.
 */
function* networkUrlMasks(text: string, cut: boolean): Generator<Mask> {
  const starts = [...text.matchAll(URL_START)];
  const stringOpenAt = stringQuoteReader(text);
  let cursor = 0;
  for (const [index, match] of starts.entries()) {
    const opened = match.index + match[0].length;
    if (opened <= cursor) continue;
    const parts = stringOpenAt(match.index, cursor) ? QUOTED_URL_PARTS : URL_PARTS;
    const opening = match[1] ?? '';
    cursor = opened;
    if (opening.endsWith('//')) {
      const authority = readAuthority(text, opening, opened, cut, parts);
      if (authority.mask !== undefined) yield authority.mask;
      cursor = authority.end;
    }
    // The path is read no further than the next URL, so each character of a run of URLs is read once.
    const query = readQuery(text, cursor, starts[index + 1]?.index, parts);
    if (query.end > query.start) {
      yield { start: query.start, hidden: query.start, end: query.end, shown: REDACTED_QUERY };
    }
    cursor = query.end;
  }
}

/**
 * Says whether a single-quoted string is open at a place in the text, asked from left to right. The quotes are
 * read in order, so one that closes a string never opens another. Those before `from` belong to a URL already
 * read, where an apostrophe is not a quote.
 */
function stringQuoteReader(text: string): (at: number, from: number) => boolean {
  const quotes = text.matchAll(STRING_QUOTE);
  let next = quotes.next();
  let open = false;
  return (at, from) => {
    for (; !next.done && next.value.index < at; next = quotes.next()) {
      if (next.value.index >= from) open = next.value[1] !== undefined;
    }
    return open;
  };
}

/**
 * The query after the path that starts at `start`, empty where the path ends without one. What looks like the
 * end of a quoted string may be part of the path, so a query past it is read too.
 */
function readQuery(
  text: string,
  start: number,
  limit: number | undefined,
  parts: UrlParts,
): Readonly<{ start: number; end: number }> {
  const path = text.slice(start, limit);
  const pathEnd = start + runEnd(path, parts.path, 0);
  if (text[pathEnd] === '?') return { start: pathEnd, end: runEnd(text, parts.query, pathEnd) };
  const wholeEnd = start + runEnd(path, URL_PARTS.path, 0);
  return text[wholeEnd] === '?'
    ? { start: wholeEnd, end: runEnd(text, URL_PARTS.query, wholeEnd) }
    : { start: pathEnd, end: pathEnd };
}

/**
 * Where the authority at `start` ends, and the mask for what it may not show. Text up to its last `@` is user
 * info. An authority the text cuts may name user info past the cut, and one that does not parse cannot be
 * told apart from user info, so either is masked with the rest of its URL.
 */
function readAuthority(
  text: string,
  opening: string,
  start: number,
  cut: boolean,
  parts: UrlParts,
): Readonly<{ mask?: Mask; end: number }> {
  const authorityEnd = runEnd(text, URL_AUTHORITY, start);
  const userInfoEnd = start + text.slice(start, authorityEnd).lastIndexOf('@') + 1;
  const userInfo = text.slice(start, userInfoEnd);
  const end = runEnd(text, parts.host, userInfoEnd);
  const mayContinue = cut && authorityEnd === text.length;
  // A client that ends the authority at a backslash would read part of the user info as the path.
  // An apostrophe is no host's first character, though the parser accepts it.
  const parses =
    !userInfo.includes('\\') &&
    text[userInfoEnd] !== "'" &&
    URL.canParse(`${opening}${text.slice(start, end)}`);
  if (authorityEnd > start && (mayContinue || !parses)) {
    const hiddenEnd = Math.max(authorityEnd, runEnd(text, parts.rest, start));
    return { mask: { start, hidden: start, end: hiddenEnd, shown: REDACTED }, end: hiddenEnd };
  }
  return userInfo === ''
    ? { end }
    : { mask: { start, hidden: start, end: userInfoEnd, shown: REDACTED_USER_INFO }, end };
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
    capRedacted(value, maxPayloadChars, (head, cut) =>
      redactNetworkPayload(value, head, maxPayloadChars, cut),
    );
  const headerMap = (value: Readonly<Record<string, string>>) =>
    redactHeadersWithinBudget(value, maxPayloadChars);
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

/**
 * One side's headers, redacted so that their serialized map is at most `max` characters, with braces,
 * separators, escapes and truncation markers counted. A value is cut to the room left, and a header whose
 * name and least safe value do not fit is left out.
 */
function redactHeadersWithinBudget(
  headers: Readonly<Record<string, string>>,
  max: number,
): Record<string, string> {
  let remaining = max - serializedLength({});
  const shown = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    const shownName = capRedacted(name, max, redactNetworkLogText);
    const separators = shown.size === 0 ? ':'.length : ',:'.length;
    const room = remaining - separators - serializedLength(shownName);
    const shownValue = SECRET_KEY.test(name)
      ? fitSerialized(REDACTED, room)
      : redactedWithinRoom(value, room);
    if (shownValue === undefined) continue;
    shown.set(shownName, shownValue);
    remaining = room - serializedLength(shownValue);
  }
  return Object.fromEntries(shown);
}

function serializedLength(value: unknown): number {
  return JSON.stringify(value).length;
}

function fitSerialized(value: string, room: number): string | undefined {
  return serializedLength(value) <= room ? value : undefined;
}

/**
 * A redacted value whose serialized form fits `room`, cut and marked when it is longer. Undefined when not
 * even the truncation marker fits.
 */
function redactedWithinRoom(value: string, room: number): string | undefined {
  const head = value.slice(0, Math.max(room, 0) + REDACTION_MARGIN_CHARS);
  const cut = head.length < value.length;
  const redacted = redactNetworkLogText(head, cut);
  const whole = cut ? undefined : fitSerialized(redacted, room);
  if (whole !== undefined) return whole;
  let left = room - serializedLength(TRUNCATION_SUFFIX);
  if (left < 0) return undefined;
  let kept = '';
  for (const char of redacted) {
    left -= serializedLength(char) - serializedLength('');
    if (left < 0) break;
    kept += char;
  }
  return `${kept}${TRUNCATION_SUFFIX}`;
}

/**
 * Folds repeated header names in arrival order, as HTTP does. It stops once the names and values read reach
 * what a projection capped at `maxPayloadChars` can redact and show, so a response with many long headers
 * costs no more than the cap. The peer names the headers, so they are collected in a map: a name such as
 * `__proto__` stays a header rather than reaching an object's prototype.
 */
export function foldNetworkHeaders(
  headers: Iterable<Readonly<{ name: string; value: string }>>,
  maxPayloadChars: number,
): Record<string, string> {
  const folded = new Map<string, string>();
  let remaining = maxPayloadChars + REDACTION_MARGIN_CHARS;
  for (const { name, value } of headers) {
    if (remaining <= 0) break;
    remaining -= name.length + value.length;
    const earlier = folded.get(name);
    folded.set(name, earlier === undefined ? value : `${earlier}, ${value}`);
  }
  return Object.fromEntries(folded);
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
function capRedacted(
  value: string,
  max: number,
  redact: (head: string, cut: boolean) => string,
): string {
  const head = value.slice(0, max + REDACTION_MARGIN_CHARS);
  const redacted = redact(head, head.length < value.length);
  return value.length > max || redacted.length > max
    ? `${redacted.slice(0, max)}${TRUNCATION_SUFFIX}`
    : redacted;
}

/**
 * A payload that parses as JSON is redacted field by field, so a secret key hides its whole value however
 * long the payload is. A JSON payload that does not parse, such as one the capture cut, is read as a JSON
 * prefix. Any other payload is redacted as text from its head.
 */
function redactNetworkPayload(whole: string, head: string, max: number, cut: boolean): string {
  if (whole.length <= MAX_PARSED_PAYLOAD_CHARS) {
    try {
      const parsed: unknown = JSON.parse(
        whole.startsWith(BYTE_ORDER_MARK) ? whole.slice(1) : whole,
      );
      return JSON.stringify(redactStructured(parsed, max, 0, { remaining: max }));
    } catch {
      // Not whole JSON: read it as a prefix below.
    }
  }
  return redactJsonPrefix(head, max) ?? redactNetworkLogText(head, cut);
}

/** Why a JSON prefix read stopped: the head ended, or the text is not JSON. */
class JsonPrefixStop extends Error {
  readonly reason: 'cut' | 'invalid';

  constructor(reason: 'cut' | 'invalid') {
    super(reason);
    this.reason = reason;
  }
}

type JsonPrefixRead = { readonly text: string; at: number; out: string; readonly max: number };

const JSON_LITERAL = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r']);

/**
 * The redacted JSON a head of a JSON payload holds, read token by token: whole keys are decoded and tested,
 * a secret key's value is hidden even when the head ends inside it, and a key the head cuts is dropped.
 * Undefined when the head is not JSON, so it is redacted as text instead.
 */
function redactJsonPrefix(head: string, max: number): string | undefined {
  const read: JsonPrefixRead = {
    text: head,
    at: head.startsWith(BYTE_ORDER_MARK) ? 1 : 0,
    out: '',
    max,
  };
  skipJsonWhitespace(read);
  const first = head[read.at];
  if (first !== '{' && first !== '[') return undefined;
  try {
    readJsonValue(read, 0, true);
  } catch (error) {
    if (!(error instanceof JsonPrefixStop)) throw error;
    if (error.reason === 'invalid') return undefined;
  }
  return read.out;
}

function readJsonValue(read: JsonPrefixRead, depth: number, emit: boolean): void {
  skipJsonWhitespace(read);
  const char = read.text[read.at];
  if (char === undefined) throw new JsonPrefixStop('cut');
  if (depth >= MAX_JSON_DEPTH) {
    if (emit) read.out += JSON.stringify(TRUNCATION_SUFFIX);
    throw new JsonPrefixStop('cut');
  }
  if (char === '{' || char === '[') {
    readJsonContainer(read, depth, emit, char === '{');
    return;
  }
  if (char === '"') {
    const value = readJsonString(read, emit);
    if (emit) read.out += JSON.stringify(capRedacted(value, read.max, redactNetworkLogText));
    return;
  }
  JSON_LITERAL.lastIndex = read.at;
  const literal = JSON_LITERAL.exec(read.text)?.[0];
  if (literal === undefined) throw new JsonPrefixStop('invalid');
  read.at += literal.length;
  // A literal that reaches the end of the head may be a number the cut shortened.
  if (read.at === read.text.length) throw new JsonPrefixStop('cut');
  if (emit) read.out += literal;
}

function readJsonContainer(
  read: JsonPrefixRead,
  depth: number,
  emit: boolean,
  object: boolean,
): void {
  const closer = object ? '}' : ']';
  if (emit) read.out += object ? '{' : '[';
  read.at += 1;
  skipJsonWhitespace(read);
  if (read.text[read.at] === closer) {
    readJsonSeparator(read, closer, emit);
    return;
  }
  do {
    if (object) readJsonField(read, depth, emit);
    else readJsonValue(read, depth + 1, emit);
  } while (!readJsonSeparator(read, closer, emit));
}

/** Reads the comma or the closer after a member. True when it closed the container. */
function readJsonSeparator(read: JsonPrefixRead, closer: string, emit: boolean): boolean {
  skipJsonWhitespace(read);
  const next = read.text[read.at];
  if (next === undefined) throw new JsonPrefixStop('cut');
  if (next !== closer && next !== ',') throw new JsonPrefixStop('invalid');
  read.at += 1;
  if (emit) read.out += next;
  return next === closer;
}

function readJsonField(read: JsonPrefixRead, depth: number, emit: boolean): void {
  skipJsonWhitespace(read);
  const quote = read.text[read.at];
  if (quote === undefined) throw new JsonPrefixStop('cut');
  if (quote !== '"') throw new JsonPrefixStop('invalid');
  const key = readJsonString(read, false);
  skipJsonWhitespace(read);
  const colon = read.text[read.at];
  if (colon === undefined) throw new JsonPrefixStop('cut');
  if (colon !== ':') throw new JsonPrefixStop('invalid');
  read.at += 1;
  if (emit) read.out += `${JSON.stringify(capRedacted(key, read.max, redactNetworkLogText))}:`;
  if (!SECRET_KEY.test(key)) {
    readJsonValue(read, depth + 1, emit);
    return;
  }
  if (emit) read.out += JSON.stringify(REDACTED);
  readJsonValue(read, depth + 1, false);
}

/** A whole string token, decoded. A string the head cuts is shown redacted when `emitCut` asks for it. */
function readJsonString(read: JsonPrefixRead, emitCut: boolean): string {
  const start = read.at;
  for (let index = start + 1; index < read.text.length; index += 1) {
    const char = read.text[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '"') {
      read.at = index + 1;
      try {
        return JSON.parse(read.text.slice(start, read.at)) as string;
      } catch {
        throw new JsonPrefixStop('invalid');
      }
    }
  }
  if (emitCut) read.out += `"${redactNetworkLogText(read.text.slice(start + 1), true)}`;
  throw new JsonPrefixStop('cut');
}

function skipJsonWhitespace(read: JsonPrefixRead): void {
  while (JSON_WHITESPACE.has(read.text[read.at] ?? '')) read.at += 1;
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
