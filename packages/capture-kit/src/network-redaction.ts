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
const SECRET_WORD = String.raw`authorization|cookie|token|secret|password|passwd|credential|signature|api[-_ ]?key|auth[-_ ]?key|access[-_ ]?key|private[-_ ]?key|user[-_ ]?code|device[-_ ]?code|code[-_]?verifier|pwd|passphrase|passcode|session[-_]?id|subscription[-_]?key|functions[-_]?key`;
/** Header names that are secret only as a whole word: `X-Auth`, not `X-Author`. */
const SECRET_HEADER = String.raw`(?<![A-Za-z0-9_-])(?:authentication|x[-_](?:auth|csrf|session))(?![A-Za-z0-9_-])`;
/**
 * A field name that holds a secret: one containing a secret word or a secret header name, or the bare `key` and
 * `sig` of signed URLs.
 */
const SECRET_KEY = new RegExp(String.raw`(?:${SECRET_WORD})|${SECRET_HEADER}|^(?:key|sig)$`, 'i');
/** A short secret word that is a whole part of a name, as in `db_pass`, `userPin` or `otpCode`, not in `passed`. */
const SHORT_SECRET_PART =
  /(?<![A-Za-z0-9])(?:otp|pass|pin)(?![a-z0-9])|(?<![A-Z])(?:Otp|Pass|Pin)(?![a-z0-9])|(?<![A-Z0-9])(?:OTP|PASS|PIN)(?![A-Z0-9](?![a-z]))/;
/** What ends a field name: a colon or an equals sign, with any space before it, or the blank line of a form part. */
const FIELD_SEPARATOR = /(?<!\s)\s*[:=]|\r?\n[ \t]*\r?\n/g;
/** A secret name written with a space, up to its end. */
const SPACED_SECRET_NAME = /(?:api|access|private|user|device) (?:key|code)$/i;
const SPACED_SECRET_NAME_CHARS = 'private code'.length;
/** A quoted name that is only `key` or `sig`. */
const QUOTED_BARE_SECRET_NAME = /(?:^|[^A-Za-z0-9_-])(?:key|sig)[\\"']*$/i;
const NAME_CHAR = /[A-Za-z0-9_$.[\]-]/;
const NAME_PART_BREAK = /[$.[\]]/;
/** The start of an unquoted value on the line of its name. Any other value may run over more lines. */
const LINE_VALUE_START = /[ \t]*(?!-----)[A-Za-z0-9_.~+/$@!*-]/y;
/** The rest of a line, with the indented lines that continue it. */
const CONTINUED_LINE = /[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/y;
const BLANKS = /[ \t]*/y;
/** An opening tag, which may name the secret its text holds. */
const OPENING_TAG = /<(?![/!?])[^<>]*>/g;
/** A bearer scheme and any punctuation after it. The token runs from there to the next space. */
const BEARER_SCHEME = /(?<![A-Za-z0-9])bearer[\s:=,"'\\]+/gi;
/** Starts only where a run of token characters starts, so a long run is read once rather than once per boundary. */
const JWT_LIKE =
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
/** The head of a JWT that the end of the text cuts. */
const CUT_JWT = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?$/g;
/** The start of a URL's authority: a colon and two slashes, escaped or not. */
const URL_AUTHORITY_START = /^:(?:\\*\/){2}$/;
/** The slashes before an authority, escaped or not. Backslashes before a quote escape it and start none. */
const AUTHORITY_START = /(?::|(?<![:/\\])(?=[/\\]{2}))(?!\\+["'])[/\\]+/g;
/** Everything up to the path, the query or a space, quotes included, so user info is read whole. */
const AUTHORITY = /[^\s/?#]*/y;
const HOST_NAME = String.raw`(?:\[[\da-f:.]+\]|[\p{L}\p{N}._~-]+)`;
/** A number up to 65535. More digits are part of a password. */
const PORT_NUMBER = String.raw`(?:6553[0-5]|655[0-2]\d|65[0-4]\d\d|6[0-4]\d{3}|[1-5]?\d{1,4})`;
/** A host, with a port or without one. */
const HOST = String.raw`${HOST_NAME}(?::${PORT_NUMBER})?`;
/** The host that comes before a port. */
const HOST_BEFORE_PORT = new RegExp(String.raw`^${HOST_NAME}(?=:\d)`, 'iu');
/** A name of three or more parts that ends in letters, which reads as a host when a port follows it. */
const DOTTED_HOST = /^(?:[A-Za-z0-9-]+\.){2,}[A-Za-z]{2,}$/;
/** What comes before a name in a path or a form. */
const PATH_OR_FORM = /[/\\&?;]/;
/** Punctuation that closes the text around a URL. */
const CLOSING = String.raw`["'\\,;)}\]<>|&` + '`]';
/** The end of a word, with at most punctuation before it. */
const WORD_END = String.raw`(?:[.:]|${CLOSING})*(?:\s|$)`;
/** A port that ends its word. Digits that anything else follows may start a password. */
const PORT = new RegExp(`${PORT_NUMBER}(?=${WORD_END})`, 'y');
/** The port of a URL, which a path or a query may also follow. */
const URL_PORT = new RegExp(String.raw`${PORT_NUMBER}(?=\\*[/?]|${WORD_END})`, 'y');
/** An authority that is a host, and at most the colon and the punctuation that follow the URL. */
const HOST_ONLY = new RegExp(`^(?:${HOST})?:?${CLOSING}*$`, 'iu');
/** An authority that starts with a host and runs on into the text after the URL. */
const HOST_AND_TEXT = new RegExp(`^${HOST}${CLOSING}`, 'iu');
const REST_OF_LINE = /[^\r\n]*/y;
const WORD = /\S+/g;
const REST_OF_WORD = /\S*/y;
/** The masks the kernel's `redactUrl` shows for user info and a query. */
const REDACTED_USER_INFO = 'REDACTED:REDACTED@';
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
const BYTE_ORDER_MARK = String.fromCodePoint(0xfe_ff);
/** How deep a parsed payload is walked; anything deeper is cut, so a hostile nesting cannot exhaust the stack. */
const MAX_JSON_DEPTH = 64;
/** The longest payload parsed as JSON; a longer one is redacted as text from its head. */
export const MAX_PARSED_PAYLOAD_CHARS = 256 * 1024;

/**
 * A credential and the words that introduce it: `start` is where those words start, and `hidden` to `end` is
 * the stretch that is not shown, with `shown` in its place.
 */
type Mask = Readonly<{ start: number; hidden: number; end: number; shown: string }>;

/** The text with some layers of escaping undone, and where in the original each of its characters starts. */
type Reading = Readonly<{ text: string; originalAt: (index: number) => number }>;

/**
 * Redacts the credentials that text of no known structure can carry: secret fields, bearer, `adc_` and JWT-like
 * tokens, and the query and user info of URLs. `cut` says the text is the head of a longer value.
 *
 * Where a secret ends is never guessed from a quote, a bracket or a comma. A secret field hides the rest of the
 * text, or the rest of its line when its value is not quoted, and a URL's query hides everything up to a space.
 *
 * Every rule reads the text as it arrived, so none can remove what another one needs. It also reads the text
 * with each layer of escaping undone. Every mask covers a stretch of the original text.
 */
export function redactNetworkLogText(text: string, cut = false): string {
  return applyMasks(text, textMasks(text, cut));
}

function textMasks(text: string, cut: boolean): Mask[] {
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
  return masks;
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

function* networkMasks(text: string, cut: boolean): Generator<Mask> {
  yield* secretFieldMasks(text, cut);
  yield* secretTagMasks(text);
  yield* bearerMasks(text);
  yield* credentialMasks(matchSecretTokens(text));
  yield* credentialMasks(text.matchAll(JWT_LIKE));
  if (cut) yield* credentialMasks(text.matchAll(CUT_JWT));
  yield* userInfoMasks(text, cut);
  yield* queryMasks(text);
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

/**
 * Masks what follows each secret field name. A hidden line is still read for names, since the value of one that
 * ends it may start on the next line.
 */
function* secretFieldMasks(text: string, cut: boolean): Generator<Mask> {
  let lineEnd = 0;
  for (const { start, quoted } of secretNames(text, cut)) {
    const hidden = runEnd(text, BLANKS, start);
    if (!quoted && runEnd(text, LINE_VALUE_START, start) > start) {
      if (start >= lineEnd) lineEnd = runEnd(text, CONTINUED_LINE, start);
      yield { start: hidden, hidden, end: lineEnd, shown: REDACTED };
    } else if (hidden < text.length) {
      yield { start: hidden, hidden, end: text.length, shown: REDACTED };
      return;
    }
  }
}

/**
 * Each secret field name, by where its separator ends. The names are read between separators, so no character
 * is read twice, and a quoted name also from its opening quote. The colon before a port ends no name.
 */
function* secretNames(
  text: string,
  cut: boolean,
): Generator<Readonly<{ start: number; quoted: boolean }>> {
  const ports = urlPortColons(text, cut);
  let from = 0;
  for (const match of text.matchAll(FIELD_SEPARATOR)) {
    const before = text.slice(from, match.index);
    const start = match.index + match[0].length;
    const bareHost = match[0] === ':' && endsInHost(before, text, start, cut);
    if (bareHost || ports.has(match.index)) continue;
    from = start;
    const quoted = match[0].endsWith('\n') || !endsInSecretName(before);
    if (!quoted || holdsQuotedSecretName(before) || isSecretName(quotedName(text, match.index))) {
      yield { start, quoted };
    }
  }
}

/**
 * Where the colon before the port of each URL is. An at sign later in the word makes the digits part of a
 * password, and so may one that lies past the cut.
 */
function urlPortColons(text: string, cut: boolean): ReadonlySet<number> {
  const colons = new Set<number>();
  let wordEnd = 0;
  let lastAt = -1;
  for (const { start, end, scheme, ending } of authorities(text)) {
    if (start >= wordEnd) {
      wordEnd = runEnd(text, REST_OF_WORD, start);
      lastAt = start + text.slice(start, wordEnd).lastIndexOf('@');
    }
    const host = HOST_BEFORE_PORT.exec(text.slice(start, end))?.[0];
    if (!scheme || ending !== 'host' || host === undefined) continue;
    const colon = start + host.length;
    const passwordMayFollow = lastAt > colon || (cut && wordEnd === text.length);
    if (!passwordMayFollow && runEnd(text, URL_PORT, colon + 1) > colon + 1) colons.add(colon);
  }
  return colons;
}

/**
 * Whether the colon before `start` comes between a host and its port outside a URL, as in
 * `dial tcp token.example.com:443`. A name of two parts may be a field, and so may one whose last part is
 * secret or one in a path or a form, so none of them reads as a host. Neither does one whose port the cut may
 * have shortened.
 */
function endsInHost(before: string, text: string, start: number, cut: boolean): boolean {
  if (runEnd(text, PORT, start) === start) return false;
  if (cut && runEnd(text, REST_OF_WORD, start) === text.length) return false;
  const name = lastName(before);
  if (PATH_OR_FORM.test(before.slice(0, before.length - name.length).slice(-1))) return false;
  return DOTTED_HOST.test(name) && !isSecretName(name.slice(name.lastIndexOf('.') + 1));
}

/** The name that text ends in, as in `x-api-key` or `user[password]`. */
function lastName(text: string): string {
  let start = text.length;
  while (start > 0 && NAME_CHAR.test(text[start - 1] ?? '')) start -= 1;
  return text.slice(start);
}

/** Whether text ends in a secret name that is not quoted. */
function endsInSecretName(text: string): boolean {
  const name = lastName(text);
  return (
    isSecretName(name) ||
    name.split(NAME_PART_BREAK).some(isSecretName) ||
    SPACED_SECRET_NAME.test(text.slice(-SPACED_SECRET_NAME_CHARS))
  );
}

/** Whether text holds a secret word before a quote, whichever quote that is and whatever it opens or closes. */
function holdsQuotedSecretName(text: string): boolean {
  const quote = Math.max(text.lastIndexOf('"'), text.lastIndexOf("'"));
  if (quote === -1) return false;
  return isSecretName(text.slice(0, quote)) || QUOTED_BARE_SECRET_NAME.test(text);
}

/**
 * The quoted name that ends at `end`, whatever separators it holds, or an empty string. A quote behind more
 * backslashes than the closing one is part of the name.
 */
function quotedName(text: string, end: number): string {
  const quote = text[end - 1];
  if (quote !== '"' && quote !== "'") return '';
  const escapes = backslashesBefore(text, end - 1);
  let open = end - 1;
  do {
    open = open === 0 ? -1 : text.lastIndexOf(quote, open - 1);
  } while (open !== -1 && backslashesBefore(text, open) > escapes);
  return open === -1 ? '' : text.slice(open + 1, end - 1);
}

function backslashesBefore(text: string, index: number): number {
  let start = index;
  while (text[start - 1] === '\\') start -= 1;
  return index - start;
}

/** Whether a name, or text that holds one, names a secret. */
function isSecretName(name: string): boolean {
  return SECRET_KEY.test(name) || SHORT_SECRET_PART.test(name);
}

/** Masks everything after the first tag that names a secret, since its text may hold tags of its own. */
function* secretTagMasks(text: string): Generator<Mask> {
  for (const match of text.matchAll(OPENING_TAG)) {
    const start = match.index + match[0].length;
    if (!isSecretName(match[0]) || start === text.length) continue;
    yield { start, hidden: start, end: text.length, shown: REDACTED };
    return;
  }
}

/** Masks the token after each bearer scheme. Schemes in one word share its end, so the word is read once. */
function* bearerMasks(text: string): Generator<Mask> {
  let end = 0;
  for (const match of text.matchAll(BEARER_SCHEME)) {
    const hidden = match.index + match[0].length;
    if (hidden >= end) end = runEnd(text, REST_OF_WORD, hidden);
    if (hidden < end) yield { start: match.index, hidden, end, shown: REDACTED };
  }
}

/** Where a run that starts at `start` ends. `run` is sticky and may match nothing. */
function runEnd(text: string, run: RegExp, start: number): number {
  run.lastIndex = start;
  return start + (run.exec(text)?.[0].length ?? 0);
}

/** Masks the user info of each URL, or the whole of an authority that may hold some the text does not close. */
function* userInfoMasks(text: string, cut: boolean): Generator<Mask> {
  for (const { authority, start, end, ending } of authorities(text)) {
    if (ending !== 'host' || (cut && end === text.length)) {
      yield { start: authority, hidden: authority, end, shown: REDACTED };
    } else if (start > authority) {
      yield { start: authority, hidden: authority, end: start, shown: REDACTED_USER_INFO };
    }
  }
}

/** The authority of a URL: where it starts, where the host after its user info does, and where it ends. */
type Authority = Readonly<{
  authority: number;
  start: number;
  end: number;
  scheme: boolean;
  ending: AuthorityEnding;
}>;

/**
 * The authority of each URL. Its user info runs to its last `@`. After a colon that no port follows there may
 * be a password with a space in it, so that authority runs to the end of its line.
 */
function* authorities(text: string): Generator<Authority> {
  let end = 0;
  for (const match of text.matchAll(AUTHORITY_START)) {
    const authority = match.index + match[0].length;
    // The slashes of `https://https://` end one authority and start the next; others inside one start none.
    if (authority <= end) continue;
    end = runEnd(text, AUTHORITY, authority);
    if (end === authority) continue;
    const userInfo = text.slice(authority, end).lastIndexOf('@') + 1;
    const ending = authorityEnding(text.slice(authority, end), userInfo);
    if (ending === 'password') end = runEnd(text, REST_OF_LINE, end);
    const scheme = URL_AUTHORITY_START.test(match[0]);
    yield { authority, start: authority + userInfo, end, scheme, ending };
  }
}

type AuthorityEnding = 'host' | 'password' | 'unknown';

/** Whether the end of an authority reads as a host, or as part of a password that the text does not close. */
function authorityEnding(authority: string, userInfo: number): AuthorityEnding {
  if (HOST_ONLY.test(authority.slice(userInfo))) return 'host';
  if (userInfo > 0) return 'unknown';
  if (HOST_AND_TEXT.test(authority)) return 'host';
  return authority.includes(':') ? 'password' : 'unknown';
}

/** Masks the query of each URL or path, and a fragment that holds fields, up to the next space. */
function* queryMasks(text: string): Generator<Mask> {
  for (const match of text.matchAll(WORD)) {
    const word = match[0];
    const at = queryStart(word);
    if (at === undefined || at + 1 === word.length) continue;
    const start = match.index + at;
    yield { start, hidden: start, end: match.index + word.length, shown: `${word[at]}REDACTED` };
  }
}

/** The first `?` with a slash before it or an equals sign after it, or else the first `#` with one after it. */
function queryStart(word: string): number | undefined {
  const lastField = word.lastIndexOf('=');
  const first = word.indexOf('?');
  if (first !== -1 && first < lastField) return first;
  const slash = word.search(/[/\\]/);
  const afterPath = slash === -1 ? -1 : word.indexOf('?', slash);
  if (afterPath !== -1) return afterPath;
  const fragment = word.indexOf('#');
  return fragment !== -1 && fragment < lastField ? fragment : undefined;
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
    url: mapDefined(entry.url, (url) => capRedacted(url, maxPayloadChars, redactUrlField)),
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

/** A field that is one URL, so its query is hidden whole even where it holds a space. */
function redactUrlField(url: string, cut: boolean): string {
  const masks = textMasks(url, cut);
  const query = queryStart(url);
  if (query === undefined) return applyMasks(url, masks);
  const whole = { start: query, hidden: query, end: url.length, shown: `${url[query]}REDACTED` };
  return applyMasks(url, [whole, ...masks]);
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
    const shownValue = isSecretName(name)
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
 * long the payload is. Any other payload is read from its head: the JSON values it starts with, then text.
 */
function redactNetworkPayload(whole: string, head: string, max: number, cut: boolean): string {
  if (whole.length <= MAX_PARSED_PAYLOAD_CHARS) {
    try {
      const parsed: unknown = JSON.parse(
        whole.startsWith(BYTE_ORDER_MARK) ? whole.slice(1) : whole,
      );
      return JSON.stringify(redactStructured(parsed, max, 0, { remaining: max }));
    } catch {
      // Not one whole JSON value: read its head below.
    }
  }
  return redactJsonValues(head, max, cut);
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
/** What makes a JSON value part of the text after it: a separator, or any text but another value with no space before it. */
const TEXT_AFTER_VALUE = /\s*[:=]|[^\s{[]/y;

/**
 * Redacts the objects and arrays a head starts with one at a time, as in JSON lines, and what follows them as
 * text. Trailing whitespace is dropped.
 */
function redactJsonValues(head: string, max: number, cut: boolean): string {
  const read: JsonPrefixRead = {
    text: head,
    at: head.startsWith(BYTE_ORDER_MARK) ? 1 : 0,
    out: '',
    max,
  };
  let shown = '';
  let from = read.at;
  for (;;) {
    skipJsonWhitespace(read);
    if (read.at === head.length && shown !== '') return shown;
    read.out = head.slice(from, read.at);
    const ending = readJsonPrefix(read);
    if (ending === 'cut') return shown + read.out;
    if (ending === 'invalid') return shown + redactNetworkLogText(head.slice(from), cut);
    shown += read.out;
    from = read.at;
  }
}

/**
 * Reads one redacted object or array token by token: whole keys are decoded and tested, a secret key's value
 * is hidden even when the head ends inside it, and a key the head cuts is dropped.
 */
function readJsonPrefix(read: JsonPrefixRead): 'whole' | JsonPrefixStop['reason'] {
  const first = read.text[read.at];
  if (first !== '{' && first !== '[') return 'invalid';
  try {
    readJsonValue(read, 0, true);
  } catch (error) {
    if (!(error instanceof JsonPrefixStop)) throw error;
    return error.reason;
  }
  return runEnd(read.text, TEXT_AFTER_VALUE, read.at) > read.at ? 'invalid' : 'whole';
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
  if (!isSecretName(key)) {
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
type OutputBudget = { remaining: number; redactedKeys?: Map<string, string> };

function redactStructuredKey(key: string, max: number, budget: OutputBudget): string {
  if (key.length > 128) return capRedacted(key, max, redactNetworkLogText);
  const keys = (budget.redactedKeys ??= new Map());
  const known = keys.get(key);
  if (known !== undefined) return known;
  const redacted = capRedacted(key, max, redactNetworkLogText);
  if (keys.size < 128) keys.set(key, redacted);
  return redacted;
}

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
      drawDown(budget, redactStructuredKey(key, max, budget)),
      isSecretName(key)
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
