import type { NetworkScanRedaction } from '@agent-device/contracts/network-runtime';
import type {
  NetworkDump,
  NetworkDumpParserOptions,
} from '@agent-device/contracts/network-traffic';
import type { LogBackend, NetworkEntry } from '@agent-device/contracts/observability';
import {
  applyRedactionMasks,
  redactEscapedText,
  type RedactionMask,
} from '@agent-device/kernel/redaction';
import {
  enrichNetworkEntryFromAndroidLines,
  parseAndroidDurationMs,
  parseAndroidPacketId,
} from './network-traffic-android.ts';
import {
  NETWORK_HEADERS_FIELD_PATTERN,
  networkBodyFieldPattern,
  parseEmbeddedNetworkJson,
  parseNetworkStatusCode,
  parseNetworkTimestamp,
  readNetworkBody,
  readNetworkHeaders,
  readNetworkJsonNumber,
  readNetworkJsonString,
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
  readonly Readonly<{ lineIndex: number; origin: string }>[]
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
  const seen = new Set<string>();
  const identityOf = (entry: NetworkEntry, scan: NetworkScan) =>
    scan.entryIdentities.get(entry) ?? networkEntryKey(entry);
  for (const entry of entries) {
    const identity = identityOf(entry, primary);
    identities.set(entry, identity);
    seen.add(identity);
  }
  for (const entry of secondary.dump.entries) {
    if (entries.length >= maxEntries) break;
    const identity = identityOf(entry, secondary);
    if (seen.has(identity)) continue;
    seen.add(identity);
    identities.set(entry, identity);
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
  const startIndex = Math.max(0, allLines.length - maxScanLines);
  const lines = allLines.slice(startIndex);
  const redactPatterns = options.redactPatterns;
  const cfNetwork = indexCfNetworkScan(
    lines,
    options.backend,
    options.joinCfNetworkOutcomes,
    redactPatterns,
  );
  const entries: NetworkEntry[] = [];
  const entryIdentities = new Map<NetworkEntry, string>();
  // Only a redacted scan needs the digest: without rules the merge key stays the public entry
  // key, exactly as before.
  const hasRules = redactPatterns !== undefined && redactPatterns.length > 0;
  for (let i = lines.length - 1; i >= 0 && entries.length < maxEntries; i -= 1) {
    if (!lines[i]?.trim()) continue;
    // The entry is parsed from the original line: masking a line first can consume a value an
    // anchored rule would match whole, so the rules meet the original decoded values, not these.
    const parsed = parseNetworkLine(
      lines,
      i,
      lineNumberOffset + startIndex + i + 1,
      options.backend,
      include,
      maxPayloadChars,
      cfNetwork.connections,
      cfNetwork.openingOutcomes,
      redactPatterns,
    );
    if (parsed) {
      entries.push(parsed);
      if (hasRules) entryIdentities.set(parsed, scanIdentity(lines[i] ?? ''));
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
    unnamedRequestIds: Object.freeze(cfNetwork.unnamedRequestIds),
  });
}

/**
 * The window's lines with the configured rules applied, for readers whose output the scan shows:
 * the Apple connection index, so a reused task's origin is redacted. Escaped spellings a pattern
 * cannot match directly are read through their escapes. No rules read nothing.
 */
function redactScanLines(lines: string[], patterns: readonly RegExp[] | undefined): string[] {
  if (patterns === undefined || patterns.length === 0) return lines;
  return lines.map((line) => redactEscapedText(line, patterns));
}

/** The Apple connection index a scan window carries, when its backend logs connections. */
function indexCfNetworkScan(
  lines: string[],
  backend: LogBackend | undefined,
  joinOutcomes: boolean | undefined,
  patterns: readonly RegExp[] | undefined,
): Readonly<{
  connections: CfNetworkConnectionIndex | undefined;
  openingOutcomes: ReadonlyMap<number, CfNetworkOutcome> | undefined;
  unnamedRequestIds: string[];
}> {
  if (!isAppleBackend(backend)) {
    return { connections: undefined, openingOutcomes: undefined, unnamedRequestIds: [] };
  }
  const scanLines = redactScanLines(lines, patterns);
  const connections = indexCfNetworkConnections(scanLines);
  const openingOutcomes =
    connections && joinOutcomes ? indexCfNetworkOpeningOutcomes(scanLines) : undefined;
  return {
    connections,
    openingOutcomes,
    unnamedRequestIds: connections ? collectUnnamedCfNetworkTasks(scanLines, connections) : [],
  };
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
  lines: string[],
  lineIndex: number,
  lineNumber: number,
  backend: LogBackend | undefined,
  include: NetworkDump['include'],
  maxPayloadChars: number,
  cfNetworkConnections: CfNetworkConnectionIndex | undefined,
  openingOutcomes: ReadonlyMap<number, CfNetworkOutcome> | undefined,
  redactPatterns: readonly RegExp[] | undefined,
): NetworkEntry | null {
  const line = lines[lineIndex]?.trim();
  if (!line) return null;
  const json = parseEmbeddedNetworkJson(line);
  let displayed: Readonly<{ line: string; json: Record<string, unknown> | null }>;
  try {
    displayed = renderNetworkLine(line, json, redactPatterns);
  } catch (error) {
    // A changed record too deep to serialize fails this entry closed: neither the entry nor its
    // original line reaches the dump, and the entries beside it are untouched.
    if (error instanceof RangeError) return null;
    throw error;
  }
  const opened = parseNetworkIdentity(displayed.line, displayed.json);
  const outcome = opened ? openingOutcomes?.get(lineIndex) : undefined;
  const identity =
    (opened && outcome ? { ...opened, ...outcome } : opened) ??
    (cfNetworkConnections
      ? parseCfNetworkReusedTaskIdentity(displayed.line, cfNetworkConnections, lineIndex)
      : null);
  if (!identity) return null;
  const result = createNetworkEntry(displayed.line, lineNumber, identity, maxPayloadChars);
  if (backend === 'android') enrichNetworkEntryFromAndroidLines(result, lines, lineIndex);
  applyNetworkProjection(result, displayed.line, displayed.json, include, maxPayloadChars);
  return result;
}

/** The keys whose raw-line fallbacks feed the request-body and response-body fields. */
const REQUEST_BODY_FALLBACK_KEYS = ['requestBody', 'body', 'payload', 'request'] as const;
const RESPONSE_BODY_FALLBACK_KEYS = ['responseBody', 'response'] as const;

/** The kernel's mask word for a whole match; a fallback field takes it only when shown in full. */
const WHOLE_VALUE_REDACTION = '[REDACTED]';

/**
 * The line an entry displays, under the configured rules: the record's decoded values are
 * redacted first, so a rule anchored to a whole value meets the value JSON decoding yields and
 * overlapping matches combine into one coverage; then the rules read the rendered line — the
 * sanitized record's serialization included — so the raw text around the values and the
 * fallback fields carry the same redaction. With no rules the line renders exactly as it arrived.
 *
 * A changed record too deeply nested to serialize throws the serializer's RangeError; the caller
 * fails that entry closed rather than showing the line it came from.
 */
function renderNetworkLine(
  line: string,
  json: Record<string, unknown> | null,
  patterns: readonly RegExp[] | undefined,
): Readonly<{ line: string; json: Record<string, unknown> | null }> {
  if (patterns === undefined || patterns.length === 0) return { json, line };
  if (json !== null && sanitizeDecodedNetworkValue(json, patterns)) {
    const start = line.indexOf('{');
    const end = line.lastIndexOf('}');
    const rendered = `${line.slice(0, start)}${JSON.stringify(json)}${line.slice(end + 1)}`;
    return { json, line: redactNetworkSourceLine(rendered, json, patterns) };
  }
  return { json, line: redactNetworkSourceLine(line, json, patterns) };
}

/**
 * One source line as the rules render it: a fallback field the rules match in whole is masked
 * across the field's own span, because a rule anchored to the value's edges matches the value the
 * readers extract but never the line carrying it; then the line reads through its escapes, so the
 * raw text around the fields carries the redaction the fields carry.
 */
function redactNetworkSourceLine(
  line: string,
  json: Record<string, unknown> | null,
  patterns: readonly RegExp[],
): string {
  const masks: RedactionMask[] = [];
  for (const { start, end, value } of fallbackValueSpans(line, json)) {
    // Only a whole-value match needs the span: a partial reading of the value is the line-level
    // pass's own to make, over the same text.
    if (redactEscapedText(value, patterns) !== WHOLE_VALUE_REDACTION) continue;
    masks.push({ start, hidden: start, end, shown: WHOLE_VALUE_REDACTION });
  }
  return redactEscapedText(masks.length > 0 ? applyRedactionMasks(line, masks) : line, patterns);
}

/** A fallback field value with the span it occupies in the line. */
type FallbackValueSpan = Readonly<{ start: number; end: number; value: string }>;

/**
 * Every value the raw-line readers would extract from this line, with its span: each reader's
 * record path wins over its raw-line path, so a key the record holds adds no span — its value is
 * already redacted where it was decoded.
 */
function fallbackValueSpans(
  line: string,
  json: Record<string, unknown> | null,
): readonly FallbackValueSpan[] {
  const spans: FallbackValueSpan[] = [];
  if (!readNetworkJsonString(json, ['url', 'requestUrl'])) {
    const url = groupSpan(URL_FIELD.exec(line), 1) ?? groupSpan(URL_REGEX.exec(line), 0);
    if (url) spans.push(url);
  }
  if (
    json?.headers === undefined &&
    json?.requestHeaders === undefined &&
    json?.responseHeaders === undefined
  ) {
    const headers = groupSpan(NETWORK_HEADERS_FIELD_PATTERN.exec(line), 1);
    if (headers) spans.push(headers);
  }
  for (const keys of [REQUEST_BODY_FALLBACK_KEYS, RESPONSE_BODY_FALLBACK_KEYS]) {
    const span = bodyFallbackSpan(line, json, keys);
    if (span) spans.push(span);
  }
  return spans;
}

function bodyFallbackSpan(
  line: string,
  json: Record<string, unknown> | null,
  keys: readonly string[],
): FallbackValueSpan | undefined {
  for (const key of keys) {
    if (json?.[key] !== undefined) return undefined;
    const match = networkBodyFieldPattern(key).exec(line);
    const indices = match?.indices?.[1];
    if (indices && match?.[1]) return trimmedSpan(match[1], indices);
  }
  return undefined;
}

/** The group's span in the line, as the readers would trim it; undefined when it holds no text. */
function groupSpan(match: RegExpExecArray | null, group: number): FallbackValueSpan | undefined {
  const indices = (
    match as (RegExpExecArray & { indices?: readonly (readonly [number, number])[] }) | null
  )?.indices?.[group];
  if (!match || !indices || !match[group]) return undefined;
  return trimmedSpan(match[group], indices);
}

function trimmedSpan(
  value: string,
  indices: readonly [number, number],
): FallbackValueSpan | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const start = indices[0] + (value.length - value.trimStart().length);
  return { start, end: start + trimmed.length, value: trimmed };
}

/**
 * Redacts every string value of the parsed record in place, walking with an explicit stack so a
 * hostile nesting cannot exhaust the call stack and no depth blanket hides a value. Every string
 * is tested; only the matching ones are replaced. Returns whether any string changed.
 */
function sanitizeDecodedNetworkValue(
  root: Record<string, unknown>,
  patterns: readonly RegExp[],
): boolean {
  let changed = false;
  const stack: (Record<string, unknown> | unknown[])[] = [root];
  while (stack.length > 0) {
    const container = stack.pop();
    if (!container) continue;
    const children: [string | number, unknown][] = Array.isArray(container)
      ? container.map((value, index): [string | number, unknown] => [index, value])
      : Object.entries(container);
    for (const [key, value] of children) {
      if (typeof value === 'string') {
        const redacted = redactEscapedText(value, patterns);
        if (redacted !== value) {
          // JSON.parse yields plain records and arrays; the slot write reaches either by key.
          (container as Record<string | number, unknown>)[key] = redacted;
          changed = true;
        }
      } else if (isJsonContainer(value)) {
        stack.push(value);
      }
    }
  }
  return changed;
}

/** The structured values of a parsed record: plain containers only, never primitives or null. */
function isJsonContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object';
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
function indexCfNetworkConnections(lines: readonly string[]): CfNetworkConnectionIndex {
  const index = new Map<string, { lineIndex: number; origin: string }[]>();
  for (const [lineIndex, line] of lines.entries()) {
    const match = CFNETWORK_CONNECTION_URL.exec(line);
    if (!match) continue;
    const key = cfNetworkConnectionKey(line, match[1] as string);
    const origin = key === undefined ? undefined : readCfNetworkOrigin(match[2] as string);
    if (!origin || key === undefined) continue;
    const openings = index.get(key);
    if (openings) openings.push({ lineIndex, origin });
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

function readCfNetworkOpeningKey(line: string): string | undefined {
  const opening = CFNETWORK_CONNECTION_URL.exec(line);
  return opening ? cfNetworkConnectionKey(line, opening[1] as string) : undefined;
}

/**
 * An opening line names the URL; the summary of the task that opened the connection names the
 * outcome. A summary without `reused` belongs to that task, and it follows the most recent opening
 * of its connection, so a recycled connection number does not lend its summary to an earlier opening.
 * Keys are opening line indexes.
 */
function indexCfNetworkOpeningOutcomes(
  lines: readonly string[],
): ReadonlyMap<number, CfNetworkOutcome> {
  const latestOpening = new Map<string, number>();
  const outcomes = new Map<number, CfNetworkOutcome>();
  for (const [lineIndex, line] of lines.entries()) {
    const openingKey = readCfNetworkOpeningKey(line);
    if (openingKey !== undefined) {
      latestOpening.set(openingKey, lineIndex);
      continue;
    }
    const summary = readCfNetworkOpeningSummary(line);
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
