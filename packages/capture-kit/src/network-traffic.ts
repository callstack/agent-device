import type { NetworkScanRedaction } from '@agent-device/contracts/network-runtime';
import type {
  NetworkDump,
  NetworkDumpParserOptions,
} from '@agent-device/contracts/network-traffic';
import type { LogBackend, NetworkEntry } from '@agent-device/contracts/observability';
import {
  applyRedactionMasks,
  collectRedactionMasks,
  type RedactionMask,
} from '@agent-device/kernel/redaction';
import {
  enrichNetworkEntryFromAndroidLines,
  parseAndroidDurationMs,
  parseAndroidPacketId,
} from './network-traffic-android.ts';
import {
  findNetworkBodySpan,
  findNetworkHeadersSpan,
  groupSpan,
  parseEmbeddedNetworkJson,
  parseNetworkStatusCode,
  parseNetworkTimestamp,
  readNetworkBody,
  readNetworkHeaders,
  readNetworkJsonNumber,
  readNetworkJsonString,
  scanJsonStringTokens,
  type NetworkFieldSpan,
} from './network-traffic-value.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
// The `d` flags carry each match's group indices, so a rule's mask lands on the exact span a
// fallback reader would extract.
const METHOD_WITH_URL_REGEX = new RegExp(`\\b(${HTTP_METHODS.join('|')})\\b\\s+https?:\\/\\/`, 'i');
const URL_REGEX = /https?:\/\/[^\s"'<>\])]+/di;
const CFNETWORK_CONNECTION_URL = /\[C(\d+)\b[^\]]*?\burl:\s*([^\s,\]]+)/;
const CFNETWORK_TASK_SUMMARY = /\bsummary for task (?:success|failure)\s*\{([^}]*)\}/;
// `Task <UUID>.<seq>` identifies one request across every line it appears on,
// so the same request seen in two scan windows reconciles to one.
const CFNETWORK_TASK_ID = /\bTask\s+<([0-9A-Fa-f-]+)>\.<(\d+)>/;
// `name[pid:tid]` in the compact unified-log prefix. Connection numbers restart
// per process, so a number alone would let a relaunched app inherit the origin
// its predecessor opened; the pid is what keeps those apart.
const LOG_PROCESS_IDENTITY = /(?:^|\s)(\S+)\[(\d+):[0-9a-f]+\]/;
// `url: <value>,` is a delimited field, so the separator belongs to the format
// rather than to the URL. A bare URL elsewhere keeps whatever it matched, since
// nothing there establishes that trailing punctuation is not part of the path.
const URL_FIELD = /\burl:\s*(https?:\/\/[^\s,\]]+)/di;

/** Connection openings in scan order, so a recycled number resolves to its most recent opening. */
type CfNetworkConnectionIndex = ReadonlyMap<
  string,
  readonly Readonly<{ lineIndex: number; origin: string | undefined }>[]
>;

/**
 * A scan's public dump, and the identities behind its `unnamedRequests` and `entryIdentities`.
 *
 * The identities exist to reconcile two scan windows and have no place in a
 * response, where their number tracks the log rather than the caller's entry
 * limit. They sit beside the dump rather than on it so that a route returning
 * `scan.dump` cannot carry them out by accident: every producer of a dump is a
 * response boundary, and this is the one shape that does not rely on each of
 * them remembering.
 */
export type NetworkScan = Readonly<{
  dump: NetworkDump;
  /**
   * A digest of each entry's original source line, beside the dump it matches. Dedup compares
   * these, so two requests differing only in a redacted secret stay distinct while true
   * duplicates collapse; a digest retains no secret of its own.
   */
  entryIdentities: ReadonlyMap<NetworkEntry, string>;
  /**
   * A digest of each entry's rendered line, beside the source identities. The live window's text
   * was already redacted by the writer while a recovered history keeps its original text, so the
   * same request can carry different source lines in the two windows; the renderings meet where
   * the secrets hide alike. A digest retains no secret of its own.
   */
  renderedIdentities: ReadonlyMap<NetworkEntry, string>;
  unnamedRequestIds: readonly string[];
}>;

/**
 * The scan a window is admitted to: the configured rules redact its lines when they can be
 * applied, and an unredactable configuration refuses the window before any line is read, so no
 * unredacted text is parsed only to be dropped.
 */
export function readAdmittedNetworkScan(
  content: string,
  options: NetworkDumpParserOptions,
  redaction: NetworkScanRedaction,
): NetworkScan {
  if (redaction.status === 'unredactable') return unscannedNetworkScan(options);
  return readRecentNetworkTrafficFromText(content, {
    ...options,
    redactPatterns: redaction.patterns,
  });
}

/**
 * The shape of a window that was not scanned: the caller's path, existence, and limit resolution,
 * with every count at zero. A missing app log and a refused scan share it.
 */
function unscannedNetworkScan(options: NetworkDumpParserOptions): NetworkScan {
  return Object.freeze({
    dump: Object.freeze({
      path: options.path,
      exists: options.exists,
      scannedLines: 0,
      matchedLines: 0,
      entries: Object.freeze([]),
      unnamedRequests: 0,
      include: options.include ?? 'summary',
      limits: Object.freeze({
        maxEntries: clampInt(options.maxEntries, 25, 1, 200),
        maxPayloadChars: clampInt(options.maxPayloadChars, 2048, 64, 16_384),
        maxScanLines: clampInt(options.maxScanLines, 4000, 100, 20_000),
      }),
    }),
    entryIdentities: new Map(),
    renderedIdentities: new Map(),
    unnamedRequestIds: Object.freeze([]),
  });
}

export function mergeNetworkScans(
  primary: NetworkScan,
  secondary: NetworkScan,
  maxEntries = primary.dump.limits.maxEntries,
): NetworkScan {
  const entries = primary.dump.entries.slice(0, maxEntries);
  const identities = new Map<NetworkEntry, string>();
  const rendered = new Map<NetworkEntry, string>();
  const seen = new Set<string>();
  // Rendering credits belong to the primary rows alone: a secondary row meets the history through
  // the renderings the primary carries, and a secondary row never spends a credit on another
  // secondary row.
  const renderedCounts = new Map<string, number>();
  const identityOf = (entry: NetworkEntry, scan: NetworkScan) =>
    scan.entryIdentities.get(entry) ?? networkEntryKey(entry);
  const renderedOf = (entry: NetworkEntry, scan: NetworkScan) =>
    scan.renderedIdentities.get(entry) ?? networkEntryKey(entry);
  for (const entry of entries) {
    const identity = identityOf(entry, primary);
    const renderedId = renderedOf(entry, primary);
    identities.set(entry, identity);
    rendered.set(entry, renderedId);
    seen.add(identity);
    renderedCounts.set(renderedId, (renderedCounts.get(renderedId) ?? 0) + 1);
  }
  // Exact source matches are reserved first: a pairing an exact match consumes cannot also meet
  // through a rendering, whatever order the rows arrive in.
  for (const entry of secondary.dump.entries) {
    if (!seen.has(identityOf(entry, secondary))) continue;
    const renderedId = renderedOf(entry, secondary);
    const remaining = renderedCounts.get(renderedId) ?? 0;
    if (remaining > 0) renderedCounts.set(renderedId, remaining - 1);
  }
  for (const entry of secondary.dump.entries) {
    if (entries.length >= maxEntries) break;
    const identity = identityOf(entry, secondary);
    // Exact source matches come first: both windows read the same original line.
    if (seen.has(identity)) continue;
    // Only an already-masked row can meet the history behind its rendering: its source line is
    // already in rendered form, so the scan changed nothing — the row came pre-masked, as the
    // live writer leaves it. An entry the scan masked itself carries an original source, and
    // distinct originals whose renderings collide each stay their own entry.
    const renderedId = renderedOf(entry, secondary);
    if (identity === renderedId) {
      const remaining = renderedCounts.get(renderedId) ?? 0;
      if (remaining > 0) {
        renderedCounts.set(renderedId, remaining - 1);
        continue;
      }
    }
    identities.set(entry, identity);
    rendered.set(entry, renderedId);
    seen.add(identity);
    entries.push(entry);
  }
  // The two windows can cover different, overlapping, or disjoint traffic. A
  // request either window named is named, and the rest union by identity, so
  // neither window's blind spot inflates or masks the other's.
  const named = new Set(
    [...primary.dump.entries, ...secondary.dump.entries]
      .map((entry) => entry.packetId)
      .filter((id): id is string => id !== undefined),
  );
  const unnamedRequestIds = [
    ...new Set([...primary.unnamedRequestIds, ...secondary.unnamedRequestIds]),
  ].filter((id) => !named.has(id));
  return Object.freeze({
    dump: Object.freeze({
      ...primary.dump,
      matchedLines: entries.length,
      entries: Object.freeze(entries),
      unnamedRequests: unnamedRequestIds.length,
    }),
    entryIdentities: identities,
    renderedIdentities: rendered,
    unnamedRequestIds: Object.freeze(unnamedRequestIds),
  });
}

export function readRecentNetworkTrafficFromText(
  content: string,
  options: NetworkDumpParserOptions,
): NetworkScan {
  const lineNumberOffset = requireLineNumberOffset(options.lineNumberOffset);
  if (!options.exists) return unscannedNetworkScan(options);
  const maxEntries = clampInt(options.maxEntries, 25, 1, 200);
  const include = options.include ?? 'summary';
  const maxPayloadChars = clampInt(options.maxPayloadChars, 2048, 64, 16_384);
  const maxScanLines = clampInt(options.maxScanLines, 4000, 100, 20_000);
  const allLines = content.split('\n');
  // A trailing newline's empty final segment is an artifact of the split, not a physical record:
  // it must not consume the scan budget or displace a real record from the window.
  const trailingNewline = content.endsWith('\n');
  const physical = trailingNewline ? allLines.slice(0, -1) : allLines;
  const startIndex = Math.max(0, physical.length - maxScanLines);
  const lines = physical.slice(startIndex);
  const redactPatterns = options.redactPatterns;
  // Every window line is rendered once, as its own physical record: the sanitized records feed
  // the entry projection and every metadata index alike, so no consumer reads a line the rules
  // have not met. A blank line keeps an empty slot, and every index stays aligned by line.
  const records = renderScanRecords(lines, redactPatterns, trailingNewline);
  const cfNetwork = indexCfNetworkScan(
    records,
    lines,
    options.backend,
    options.joinCfNetworkOutcomes,
  );
  const entries: NetworkEntry[] = [];
  const entryIdentities = new Map<NetworkEntry, string>();
  const renderedIdentities = new Map<NetworkEntry, string>();
  // Only a redacted scan needs the digests: without rules the merge keys stay the public entry
  // keys, exactly as before.
  const hasRules = redactPatterns !== undefined && redactPatterns.length > 0;
  for (let i = lines.length - 1; i >= 0 && entries.length < maxEntries; i -= 1) {
    const record = records[i];
    if (!record) continue;
    const parsed = parseNetworkLine(
      record,
      i,
      lineNumberOffset + startIndex + i + 1,
      include,
      maxPayloadChars,
      cfNetwork.connections,
      cfNetwork.openingOutcomes,
    );
    if (parsed) {
      if (options.backend === 'android') {
        enrichNetworkEntryFromAndroidLines(parsed, records, i);
      }
      entries.push(parsed);
      if (hasRules) {
        // The source digest reads the source normalized like the display: an already-masked row
        // compares equal to its rendering even when the line carries padding or a carriage
        // return, while distinct originals stay distinct.
        entryIdentities.set(parsed, scanIdentity((lines[i] ?? '').trim()));
        renderedIdentities.set(parsed, scanIdentity(record));
      }
    }
  }
  return Object.freeze({
    dump: Object.freeze({
      path: options.path,
      exists: true,
      scannedLines: lines.length,
      matchedLines: entries.length,
      entries: Object.freeze(entries),
      unnamedRequests: cfNetwork.unnamedRequestIds.length,
      include,
      limits: Object.freeze({ maxEntries, maxPayloadChars, maxScanLines }),
    }),
    entryIdentities,
    renderedIdentities,
    unnamedRequestIds: Object.freeze(cfNetwork.unnamedRequestIds),
  });
}

/** The Apple connection index a scan window carries, when its backend logs connections. */
function indexCfNetworkScan(
  records: string[],
  sourceLines: string[],
  backend: LogBackend | undefined,
  joinOutcomes: boolean | undefined,
): Readonly<{
  connections: CfNetworkConnectionIndex | undefined;
  openingOutcomes: ReadonlyMap<number, CfNetworkOutcome> | undefined;
  unnamedRequestIds: string[];
}> {
  if (!isAppleBackend(backend)) {
    return { connections: undefined, openingOutcomes: undefined, unnamedRequestIds: [] };
  }
  // One owner of the scan's connection openings, taken from the physical records before any
  // rendering: masking the URL or its label cannot hide that the opening happened, and no
  // unrelated line counts as an opening. The sanitized record supplies only the key and the
  // origin.
  const openings = indexCfNetworkOpenings(sourceLines);
  const connections = indexCfNetworkConnections(records, openings);
  const openingOutcomes =
    connections && joinOutcomes ? indexCfNetworkOpeningOutcomes(records, openings) : undefined;
  return {
    connections,
    openingOutcomes,
    unnamedRequestIds: connections ? collectUnnamedCfNetworkTasks(records, connections) : [],
  };
}

/**
 * The physical records that opened a connection, by line index: an opening is a source line
 * carrying the connection URL, read before the rules rendered the record.
 */
function indexCfNetworkOpenings(lines: readonly string[]): ReadonlyMap<number, string> {
  const openings = new Map<number, string>();
  for (const [lineIndex, line] of lines.entries()) {
    const connection = CFNETWORK_CONNECTION_URL.exec(line)?.[1];
    if (connection !== undefined) openings.set(lineIndex, connection);
  }
  return openings;
}

/**
 * A digest of one original source line: the scan-local dedup identity. It distinguishes two lines
 * whose redacted forms collide without retaining the secret the redaction exists to hide.
 */
function scanIdentity(line: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < line.length; index += 1) {
    const character = line.charCodeAt(index);
    h1 = Math.imul(h1 ^ character, 2654435761);
    h2 = Math.imul(h2 ^ character, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function isAppleBackend(backend: LogBackend | undefined): boolean {
  return backend === 'ios-simulator' || backend === 'ios-device' || backend === 'macos';
}

function requireLineNumberOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('Network line number offset must be a non-negative integer');
  }
  return value;
}

function parseNetworkLine(
  record: string,
  lineIndex: number,
  lineNumber: number,
  include: NetworkDump['include'],
  maxPayloadChars: number,
  cfNetworkConnections: CfNetworkConnectionIndex | undefined,
  openingOutcomes: ReadonlyMap<number, CfNetworkOutcome> | undefined,
): NetworkEntry | null {
  const json = parseEmbeddedNetworkJson(record);
  const opened = parseNetworkIdentity(record, json);
  const outcome = opened ? openingOutcomes?.get(lineIndex) : undefined;
  const identity =
    (opened && outcome ? { ...opened, ...outcome } : opened) ??
    (cfNetworkConnections
      ? parseCfNetworkReusedTaskIdentity(record, cfNetworkConnections, lineIndex)
      : null);
  if (!identity) return null;
  const result = createNetworkEntry(record, lineNumber, identity, maxPayloadChars);
  applyNetworkProjection(result, record, json, include, maxPayloadChars);
  return result;
}

/** The keys whose raw-line fallbacks feed the request-body and response-body fields. */
const REQUEST_BODY_FALLBACK_KEYS = ['requestBody', 'body', 'payload', 'request'] as const;
const RESPONSE_BODY_FALLBACK_KEYS = ['responseBody', 'response'] as const;

/**
 * Every window line as the scan's one sanitized record. The rules meet the physical record as
 * the source held it — leading and trailing whitespace and a CRLF carriage return included, with
 * its terminator — so a rule spanning the whitespace or the terminator finds its match; the trim
 * is display, applied after the masks. The records feed the entry projection and every metadata
 * index alike, and a blank line keeps an empty slot, so every index stays aligned by line.
 */
function renderScanRecords(
  lines: string[],
  patterns: readonly RegExp[] | undefined,
  trailingNewline: boolean,
): string[] {
  return lines.map((line, index) => {
    // A record carries its terminator unless it is the window's final unterminated fragment;
    // with a trailing newline, every record — the last included — was terminated in the source.
    const terminated = trailingNewline || index < lines.length - 1;
    const record = terminated ? `${line}\n` : line;
    const rendered =
      patterns === undefined || patterns.length === 0
        ? line
        : renderNetworkLine(line, record, parseEmbeddedNetworkJson(line), patterns);
    return rendered.trim();
  });
}

/**
 * The one sanitized record of a source line. Every mask is collected from the originals before
 * anything renders: the record as it arrived — with its terminator, so a rule consuming a newline
 * meets the physical record — the quoted value tokens of the JSON span, where each match lands on
 * the token's own source characters through JSON's escape offsets, and the fallback fields' spans
 * through the readers' own extractors. The combined set is applied once; no serialization stands
 * over the source coverage, and a match lands only on the characters that spell it.
 */
function renderNetworkLine(
  line: string,
  record: string,
  json: Record<string, unknown> | null,
  patterns: readonly RegExp[],
): string {
  const masks = collectRedactionMasks(record, patterns);
  if (json !== null) {
    const start = line.indexOf('{');
    const span = line.slice(start, line.lastIndexOf('}') + 1);
    for (const token of scanJsonStringTokens(span)) {
      pushValueMasks(masks, start, token.value, token.starts, token.ends, 0, patterns);
      // The projection trims the string fields it reads, so a rule anchored to the trimmed value
      // meets it inside the padding too: the mask lands on the value's own characters.
      if (token.key !== undefined && TRIMMED_JSON_KEYS.includes(token.key)) {
        const trimmed = token.value.trim();
        if (trimmed && trimmed !== token.value) {
          const leading = token.value.length - token.value.trimStart().length;
          pushValueMasks(masks, start, trimmed, token.starts, token.ends, leading, patterns);
        }
      }
    }
  }
  for (const field of fallbackValueSpans(line, json)) {
    for (const { start: from, end: to, shown } of collectRedactionMasks(field.value, patterns)) {
      masks.push({
        start: field.start + from,
        hidden: field.start + from,
        end: field.start + to,
        shown,
      });
    }
  }
  const rendered = applyRedactionMasks(record, masks);
  // The terminator is structure, not content: a rule that consumed it must not glue this record
  // onto the next, so the record keeps its place only when no mask took it.
  return record.endsWith('\n') && rendered.endsWith('\n') ? rendered.slice(0, -1) : rendered;
}

/** The string fields the projection reads through a trim; their rules meet the trimmed value. */
const TRIMMED_JSON_KEYS: readonly string[] = ['url', 'requestUrl', 'method', 'httpMethod'];

/**
 * Every match of a value text, translated onto the source characters the token's offsets place
 * it on, shifted past the padding the projection trims away.
 */
function pushValueMasks(
  masks: RedactionMask[],
  offset: number,
  value: string,
  starts: readonly number[],
  ends: readonly number[],
  shift: number,
  patterns: readonly RegExp[],
): void {
  for (const { start: from, end: to, shown } of collectRedactionMasks(value, patterns)) {
    masks.push({
      start: offset + starts[from + shift],
      hidden: offset + starts[from + shift],
      end: offset + ends[to - 1 + shift],
      shown,
    });
  }
}

/**
 * Every value the raw-line readers would extract from this line, with its span: each reader's
 * record path wins over its raw-line path, so a key the record holds adds no span — its value is
 * masked where it was decoded. The readers meet the line's trimmed-end view: a `.` cannot match
 * the carriage return of a CRLF record and an unflagged `$` fails before it, while the view's
 * left offsets are the line's own, so a span lands on the line's characters.
 */
function fallbackValueSpans(
  line: string,
  json: Record<string, unknown> | null,
): readonly NetworkFieldSpan[] {
  const view = line.trimEnd();
  const spans: NetworkFieldSpan[] = [];
  if (!readNetworkJsonString(json, ['url', 'requestUrl'])) {
    const url = groupSpan(URL_FIELD.exec(view), 1) ?? groupSpan(URL_REGEX.exec(view), 0);
    if (url) spans.push(url);
  }
  if (
    json?.headers === undefined &&
    json?.requestHeaders === undefined &&
    json?.responseHeaders === undefined
  ) {
    const headers = findNetworkHeadersSpan(view);
    if (headers) spans.push(headers);
  }
  for (const keys of [REQUEST_BODY_FALLBACK_KEYS, RESPONSE_BODY_FALLBACK_KEYS]) {
    for (const key of keys) {
      if (json?.[key] !== undefined) break;
      const span = findNetworkBodySpan(view, key);
      if (span) {
        spans.push(span);
        break;
      }
    }
  }
  return spans;
}

type NetworkIdentity = Readonly<{
  method?: string;
  url: string;
  status?: number;
  durationMs?: number;
  pathUnavailable?: boolean;
  packetId?: string;
}>;

function parseNetworkIdentity(
  line: string,
  maybeJson: Record<string, unknown> | null,
): NetworkIdentity | null {
  const method = parseNetworkMethod(line, maybeJson);
  const url = parseNetworkUrl(line, maybeJson);
  if (!url) return null;
  const status = parseNetworkStatus(line, maybeJson);
  if (!hasExplicitNetworkSignal(line, method.explicit, status)) {
    return null;
  }
  return { method: method.value, url, status };
}

function parseNetworkMethod(
  line: string,
  maybeJson: Record<string, unknown> | null,
): Readonly<{ value?: string; explicit: boolean }> {
  const jsonMethod = readNetworkJsonString(maybeJson, ['method', 'httpMethod']);
  const fieldMethod = /\bmethod["'=: ]+([A-Z]+)\b/i.exec(line)?.[1];
  const inlineMethod = METHOD_WITH_URL_REGEX.exec(line)?.[1];
  const value = jsonMethod ?? fieldMethod ?? inlineMethod;
  return { value: value?.toUpperCase(), explicit: Boolean(value) };
}

function parseNetworkUrl(
  line: string,
  maybeJson: Record<string, unknown> | null,
): string | undefined {
  const json = readNetworkJsonString(maybeJson, ['url', 'requestUrl']);
  if (json) return json;
  return URL_FIELD.exec(line)?.[1] ?? URL_REGEX.exec(line)?.[0];
}

function parseNetworkStatus(
  line: string,
  maybeJson: Record<string, unknown> | null,
): number | undefined {
  return (
    readNetworkJsonNumber(maybeJson, ['status', 'statusCode', 'responseCode']) ??
    parseNetworkStatusCode(line) ??
    undefined
  );
}

function hasExplicitNetworkSignal(
  line: string,
  method: boolean,
  status: number | undefined,
): boolean {
  return (
    method ||
    status !== undefined ||
    /\bURL["'=: ]+https?:\/\//i.test(line) ||
    /\bheaders?["'=: ]+/i.test(line) ||
    /\b(?:requestBody|responseBody|payload|request|response)["'=: ]+/i.test(line)
  );
}

function createNetworkEntry(
  line: string,
  lineNumber: number,
  identity: NetworkIdentity,
  maxPayloadChars: number,
): NetworkEntry {
  return {
    ...identity,
    timestamp: parseNetworkTimestamp(line),
    packetId: identity.packetId ?? parseAndroidPacketId(line) ?? undefined,
    durationMs: identity.durationMs ?? parseAndroidDurationMs(line) ?? undefined,
    raw: truncate(line, maxPayloadChars),
    line: lineNumber,
  };
}

function applyNetworkProjection(
  result: NetworkEntry,
  line: string,
  maybeJson: Record<string, unknown> | null,
  include: NetworkDump['include'],
  maxPayloadChars: number,
): void {
  if (includesHeaders(include)) {
    const headers = readNetworkHeaders(line, maybeJson);
    if (headers) result.headers = truncate(headers, maxPayloadChars);
  }
  if (includesBody(include)) {
    const requestBody = readNetworkBody(line, maybeJson, REQUEST_BODY_FALLBACK_KEYS);
    const responseBody = readNetworkBody(line, maybeJson, RESPONSE_BODY_FALLBACK_KEYS);
    if (requestBody) result.requestBody = truncate(requestBody, maxPayloadChars);
    if (responseBody) result.responseBody = truncate(responseBody, maxPayloadChars);
  }
}

function includesHeaders(include: NetworkDump['include']): boolean {
  return include === 'headers' || include === 'all';
}

function includesBody(include: NetworkDump['include']): boolean {
  return include === 'body' || include === 'all';
}

function networkEntryKey(entry: NetworkEntry): string {
  return `${entry.timestamp ?? ''}|${entry.method ?? ''}|${entry.url}|${entry.status ?? ''}|${entry.raw}`;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...<truncated>`;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  return value === undefined || !Number.isInteger(value)
    ? fallback
    : Math.max(min, Math.min(max, value));
}

/**
 * CFNetwork logs a request URL only on the `com.apple.network:connection` line
 * that opens a connection. A request that reuses a keep-alive connection emits
 * a task summary with status, timing, and byte counts but no URL anywhere, so
 * a URL-keyed reader drops it and an "endpoint was never called" check reads as
 * a definite negative. Resolving the summary against the connection it reused
 * recovers the origin; the request path is not in the log at all.
 */
function indexCfNetworkConnections(
  records: readonly string[],
  openings: ReadonlyMap<number, string>,
): CfNetworkConnectionIndex {
  const index = new Map<string, { lineIndex: number; origin: string | undefined }[]>();
  for (const [lineIndex, record] of records.entries()) {
    const connection = openings.get(lineIndex);
    if (connection === undefined) continue;
    const key = cfNetworkConnectionKey(record, connection);
    if (key === undefined) continue;
    // The origin comes only from the sanitized record: an origin the rules masked stays the
    // boundary a reused task resolves against, and never falls back across it — that would name
    // an origin the task never contacted.
    const origin = readCfNetworkOrigin(CFNETWORK_CONNECTION_URL.exec(record)?.[2] ?? '');
    const indexed = index.get(key);
    if (indexed) indexed.push({ lineIndex, origin });
    else index.set(key, [{ lineIndex, origin }]);
  }
  return index;
}

/**
 * A connection is only the same connection within one process. A line whose
 * process cannot be read correlates to nothing, so its traffic stays unnamed
 * rather than borrowing an origin the app never contacted.
 */
function cfNetworkConnectionKey(line: string, connection: string): string | undefined {
  const process = LOG_PROCESS_IDENTITY.exec(line);
  if (!process) return undefined;
  return `${process[1]}[${process[2]}]#${connection}`;
}

type CfNetworkOutcome = Readonly<{ status?: number; durationMs?: number }>;

/** A task summary that opened its own connection, keyed by the connection it names. */
function readCfNetworkOpeningSummary(
  line: string,
): Readonly<{ key: string; outcome: CfNetworkOutcome }> | undefined {
  const summary = CFNETWORK_TASK_SUMMARY.exec(line);
  if (!summary) return undefined;
  const fields = readCfNetworkSummaryFields(summary[1] as string);
  const connection = fields.get('connection');
  if (fields.get('reused') === '1' || connection === undefined) return undefined;
  const key = cfNetworkConnectionKey(line, connection);
  if (key === undefined) return undefined;
  return {
    key,
    outcome: {
      status: readCfNetworkStatus(fields.get('response_status')),
      durationMs: readCfNetworkCount(fields.get('transaction_duration_ms')),
    },
  };
}

/**
 * An opening line names the URL; the summary of the task that opened the connection names the
 * outcome. A summary without `reused` belongs to that task, and it follows the most recent opening
 * of its connection, so a recycled connection number does not lend its summary to an earlier opening.
 * Keys are opening line indexes.
 */
function indexCfNetworkOpeningOutcomes(
  records: readonly string[],
  openings: ReadonlyMap<number, string>,
): ReadonlyMap<number, CfNetworkOutcome> {
  const latestOpening = new Map<string, number>();
  const outcomes = new Map<number, CfNetworkOutcome>();
  for (const [lineIndex, record] of records.entries()) {
    const connection = openings.get(lineIndex);
    const openingKey =
      connection === undefined ? undefined : cfNetworkConnectionKey(record, connection);
    if (openingKey !== undefined) {
      latestOpening.set(openingKey, lineIndex);
      continue;
    }
    const summary = readCfNetworkOpeningSummary(record);
    const opened = summary && latestOpening.get(summary.key);
    if (summary && opened !== undefined && !outcomes.has(opened)) {
      outcomes.set(opened, summary.outcome);
    }
  }
  return outcomes;
}

function parseCfNetworkReusedTaskIdentity(
  line: string,
  index: CfNetworkConnectionIndex,
  lineIndex: number,
): NetworkIdentity | null {
  const summary = CFNETWORK_TASK_SUMMARY.exec(line);
  if (!summary) return null;
  const fields = readCfNetworkSummaryFields(summary[1] as string);
  // Without `reused` the task opened its own connection, so a URL-bearing line
  // for it is already in the log and this summary would only duplicate it.
  if (fields.get('reused') !== '1') return null;
  const connection = fields.get('connection');
  const key = connection === undefined ? undefined : cfNetworkConnectionKey(line, connection);
  const origin = key === undefined ? undefined : resolveCfNetworkOrigin(index, key, lineIndex);
  if (!origin) return null;
  return {
    url: origin,
    status: readCfNetworkStatus(fields.get('response_status')),
    durationMs: readCfNetworkCount(fields.get('transaction_duration_ms')),
    pathUnavailable: true,
    packetId: cfNetworkTaskId(line),
  };
}

function collectUnnamedCfNetworkTasks(
  lines: readonly string[],
  index: CfNetworkConnectionIndex,
): string[] {
  const unnamed = new Set<string>();
  for (const [lineIndex, line] of lines.entries()) {
    const task = unnamedCfNetworkTaskOn(line, index, lineIndex);
    if (task !== undefined) unnamed.add(task);
  }
  return [...unnamed];
}

/** The identity of a reused task on this line that resolves to no origin. */
function unnamedCfNetworkTaskOn(
  line: string,
  index: CfNetworkConnectionIndex,
  lineIndex: number,
): string | undefined {
  if (!line.includes('summary for task')) return undefined;
  const summary = CFNETWORK_TASK_SUMMARY.exec(line);
  if (!summary) return undefined;
  const fields = readCfNetworkSummaryFields(summary[1] as string);
  if (fields.get('reused') !== '1') return undefined;
  const connection = fields.get('connection');
  const key = connection === undefined ? undefined : cfNetworkConnectionKey(line, connection);
  if (key !== undefined && resolveCfNetworkOrigin(index, key, lineIndex)) return undefined;
  return cfNetworkTaskId(line);
}

/** One request's identity, scoped to its process so a relaunch cannot alias it. */
function cfNetworkTaskId(line: string): string | undefined {
  const task = CFNETWORK_TASK_ID.exec(line);
  if (!task) return undefined;
  const process = LOG_PROCESS_IDENTITY.exec(line);
  const scope = process ? `${process[1]}[${process[2]}]` : '';
  return `${scope}#${task[1]}.${task[2]}`;
}

function resolveCfNetworkOrigin(
  index: CfNetworkConnectionIndex,
  key: string,
  lineIndex: number,
): string | undefined {
  const openings = index.get(key);
  if (!openings) return undefined;
  let resolved: string | undefined;
  for (const opening of openings) {
    if (opening.lineIndex > lineIndex) break;
    resolved = opening.origin;
  }
  return resolved;
}

function readCfNetworkSummaryFields(body: string): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (const pair of body.split(',')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    fields.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
  }
  return fields;
}

function readCfNetworkOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// CFNetwork reports `-1` for a task that never received a response status.
function readCfNetworkStatus(value: string | undefined): number | undefined {
  const status = readCfNetworkCount(value);
  return status !== undefined && status > 0 ? status : undefined;
}

function readCfNetworkCount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
