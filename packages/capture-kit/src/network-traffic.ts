import { createHash } from 'node:crypto';
import type {
  NetworkDump,
  NetworkDumpParserOptions,
} from '@agent-device/contracts/network-traffic';
import type { LogBackend, NetworkEntry } from '@agent-device/contracts/observability';
import {
  enrichNetworkEntryFromAndroidLines,
  parseAndroidDurationMs,
  parseAndroidPacketId,
} from './network-traffic-android.ts';
import type { BoundedRedactionResult } from './bounded-redaction.ts';
import {
  parseEmbeddedNetworkJson,
  parseNetworkStatusCode,
  parseNetworkTimestamp,
  readNetworkBody,
  readNetworkHeaders,
  readNetworkJsonNumber,
  readNetworkJsonString,
} from './network-traffic-value.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
const METHOD_WITH_URL_REGEX = new RegExp(`\\b(${HTTP_METHODS.join('|')})\\b\\s+https?:\\/\\/`, 'i');
const URL_REGEX = /https?:\/\/[^\s"'<>\])]+/i;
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
const URL_FIELD = /\burl:\s*(https?:\/\/[^\s,\]]+)/i;

/** Connection openings in scan order, so a recycled number resolves to its most recent opening. */
type CfNetworkConnectionIndex = ReadonlyMap<
  string,
  readonly Readonly<{ lineIndex: number; origin: string }>[]
>;

/**
 * A scan's public dump, and the identities behind its `unnamedRequests` and `identities`: the
 * identities exist to reconcile two scan windows and have no place in a
 * response, where their number tracks the log rather than the caller's entry
 * limit. They sit beside the dump rather than on it so that a route returning
 * `scan.dump` cannot carry them out by accident: every producer of a dump is a
 * response boundary, and this is the one shape that does not rely on each of
 * them remembering.
 */
export type NetworkScan = Readonly<{
  dump: NetworkDump;
  unnamedRequestIds: readonly string[];
  /**
   * One dedup key per entry: a digest of the full writer-redacted record before display masking,
   * beside the entry's enriched metadata. Display masking can collapse distinct records onto one
   * shown shape; the digest keeps them distinct for the merge without retaining the record.
   */
  identities: ReadonlyMap<NetworkEntry, string>;
  /**
   * Each entry's original task ID, kept scan-side: a rule may mask the packetId the dump shows,
   * but suppression and the named/unnamed reconciliation work on the original.
   */
  taskIds: ReadonlyMap<NetworkEntry, string>;
}>;

export function mergeNetworkScans(
  primary: NetworkScan,
  secondary: NetworkScan,
  maxEntries = primary.dump.limits.maxEntries,
): NetworkScan {
  const keyOf = (entry: NetworkEntry, scan: NetworkScan) =>
    scan.identities.get(entry) ?? networkEntryKey(entry);
  const entries = primary.dump.entries.slice(0, maxEntries);
  const identities = new Map(primary.identities);
  const taskIds = new Map(primary.taskIds);
  const seen = new Set(entries.map((entry) => keyOf(entry, primary)));
  for (const entry of secondary.dump.entries) {
    if (entries.length >= maxEntries) break;
    const key = keyOf(entry, secondary);
    if (seen.has(key)) continue;
    seen.add(key);
    identities.set(entry, key);
    const taskId = secondary.taskIds.get(entry);
    if (taskId !== undefined) taskIds.set(entry, taskId);
    entries.push(entry);
  }
  // The two windows can cover different, overlapping, or disjoint traffic. A
  // request either window named is named, and the rest union by identity, so
  // neither window's blind spot inflates or masks the other's. The named set reads the
  // original task IDs, so a masked packetId cannot leave one task both listed and unnamed.
  const named = new Set(
    [
      ...primary.dump.entries.map((entry) => primary.taskIds.get(entry) ?? entry.packetId),
      ...secondary.dump.entries.map((entry) => secondary.taskIds.get(entry) ?? entry.packetId),
    ].filter((id): id is string => id !== undefined),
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
    unnamedRequestIds: Object.freeze(unnamedRequestIds),
    identities: Object.freeze(identities),
    taskIds: Object.freeze(taskIds),
  });
}

/** The marker the writer shows for redacted text; the scan shows the same bytes for a masked record. */
const REDACTED = '[REDACTED]';

type ScanLimits = Readonly<{
  maxEntries: number;
  include: NetworkDump['include'];
  maxPayloadChars: number;
  maxScanLines: number;
  lineNumberOffset: number;
}>;

function scanLimits(options: NetworkDumpParserOptions): ScanLimits {
  return {
    maxEntries: clampInt(options.maxEntries, 25, 1, 200),
    include: options.include ?? 'summary',
    maxPayloadChars: clampInt(options.maxPayloadChars, 2048, 64, 16_384),
    maxScanLines: clampInt(options.maxScanLines, 4000, 100, 20_000),
    lineNumberOffset: requireLineNumberOffset(options.lineNumberOffset),
  };
}

function missingScan(options: NetworkDumpParserOptions, limits: ScanLimits): NetworkScan {
  return Object.freeze({
    dump: Object.freeze({
      path: options.path,
      exists: false,
      scannedLines: 0,
      matchedLines: 0,
      entries: Object.freeze([]),
      unnamedRequests: 0,
      include: limits.include,
      limits: Object.freeze({
        maxEntries: limits.maxEntries,
        maxPayloadChars: limits.maxPayloadChars,
        maxScanLines: limits.maxScanLines,
      }),
    }),
    unnamedRequestIds: Object.freeze([]),
    identities: new Map(),
    taskIds: new Map(),
  });
}

type ScannedWindow = Readonly<{ lines: readonly string[]; startIndex: number }>;

function scanWindowLines(content: string, maxScanLines: number): ScannedWindow {
  const allLines = content.split('\n');
  // A trailing newline terminates the final record: its empty split element is not a line of
  // the window, so it neither consumes the scan budget nor displaces a real record from it.
  const physical = content.endsWith('\n') ? allLines.slice(0, -1) : allLines;
  const startIndex = Math.max(0, physical.length - maxScanLines);
  return { lines: physical.slice(startIndex), startIndex };
}

export function readRecentNetworkTrafficFromText(
  content: string,
  options: NetworkDumpParserOptions,
): NetworkScan {
  const limits = scanLimits(options);
  if (!options.exists) return missingScan(options, limits);
  const window = scanWindowLines(content, limits.maxScanLines);
  const scanned = scanNetworkWindow(
    window.lines,
    options,
    limits,
    limits.lineNumberOffset + window.startIndex,
  );
  return finalizeNetworkScan(options, limits, window, scanned);
}

/**
 * The one app-log scan entry every dump producer calls. The window takes the writer's own
 * redaction first; the scan then reads the redacted records and meets the same rules, through
 * the bounded worker, on every value the projection shows — the identity fields, headers,
 * bodies and their decoded string leaves, enrichment, the raw view, and each CFNetwork opening
 * URL — before truncation. A matched value shows masked or, a number, is withheld; a matched
 * value masks the record's raw whole; a matched opening URL suppresses the origins its tasks
 * borrow. A batch the rules cannot finish refuses the window rather than showing text they did
 * not protect.
 */
export async function readNetworkScan(
  content: string,
  options: NetworkDumpParserOptions,
  patterns: readonly RegExp[],
): Promise<NetworkScan> {
  if (patterns.length === 0) return readRecentNetworkTrafficFromText(content, options);
  // The bounded worker and the refusal load only for a configured scan, so no importer of the
  // scan drags the worker's modules into its eager closure.
  const { appLogRedactionIncompleteError } = await import('./capture-admission/app-log-files.ts');
  const { redactAppLogTextsBounded } = await import('./bounded-redaction.ts');
  const limits = scanLimits(options);
  if (!options.exists) return missingScan(options, limits);
  const redacted = await redactAppLogTextsBounded([{ text: content, complete: true }], patterns);
  if (redacted === undefined) throw appLogRedactionIncompleteError();
  const window = scanWindowLines(redacted[0]?.text ?? '', limits.maxScanLines);
  const shown: ShownValue[] = [];
  const scanned = scanNetworkWindow(
    window.lines,
    options,
    limits,
    limits.lineNumberOffset + window.startIndex,
    shown,
  );
  const checked = await redactAppLogTextsBounded(
    shown
      .filter((value): value is Exclude<ShownValue, { kind: 'opaque' }> => value.kind !== 'opaque')
      .map((value) => ({ text: value.text, complete: false })),
    patterns,
  );
  if (checked === undefined) throw appLogRedactionIncompleteError();
  applyShownValueChecks(scanned, shown, checked);
  return finalizeNetworkScan(options, limits, window, scanned);
}

function finalizeNetworkScan(
  options: NetworkDumpParserOptions,
  limits: ScanLimits,
  window: ScannedWindow,
  scanned: ScannedNetworkWindow,
): NetworkScan {
  // The newest entries that fit the limit win, after suppression has dropped what it dropped.
  const entries = scanned.entries.slice(0, limits.maxEntries);
  for (const entry of entries) truncateNetworkEntry(entry, limits.maxPayloadChars);
  return Object.freeze({
    dump: Object.freeze({
      path: options.path,
      exists: true,
      scannedLines: window.lines.length,
      matchedLines: entries.length,
      entries: Object.freeze(entries),
      unnamedRequests: scanned.unnamedRequestIds.length,
      include: limits.include,
      limits: Object.freeze({
        maxEntries: limits.maxEntries,
        maxPayloadChars: limits.maxPayloadChars,
        maxScanLines: limits.maxScanLines,
      }),
    }),
    unnamedRequestIds: Object.freeze(scanned.unnamedRequestIds),
    identities: scanned.identities,
    taskIds: scanned.taskIds,
  });
}

type ScannedNetworkWindow = Readonly<{
  entries: NetworkEntry[];
  unnamedRequestIds: string[];
  /** The opening line each origin-derived entry resolved its URL from. */
  originLines: Map<NetworkEntry, number>;
  identities: Map<NetworkEntry, string>;
  taskIds: Map<NetworkEntry, string>;
}>;

function scanNetworkWindow(
  lines: readonly string[],
  options: NetworkDumpParserOptions,
  limits: ScanLimits,
  windowOffset: number,
  shown?: ShownValue[],
): ScannedNetworkWindow {
  const apple = isAppleBackend(options.backend);
  const cfNetworkConnections = apple ? indexCfNetworkConnections(lines) : undefined;
  const openingOutcomes =
    cfNetworkConnections && options.joinCfNetworkOutcomes
      ? indexCfNetworkOpeningOutcomes(lines)
      : undefined;
  const unnamedRequestIds = cfNetworkConnections
    ? collectUnnamedCfNetworkTasks(lines, cfNetworkConnections)
    : [];
  const originLines = new Map<NetworkEntry, number>();
  const identities = new Map<NetworkEntry, string>();
  const taskIds = new Map<NetworkEntry, string>();
  const entries: NetworkEntry[] = [];
  const paired = new Map<number, NetworkEntry>();
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    // The unredacted scan stops at the entry limit; the boundary scan collects the whole
    // window, because suppression drops borrowed-origin entries only after the rules answer.
    if (!shown && entries.length >= limits.maxEntries) break;
    const parsed = addWindowEntry(
      lines,
      i,
      windowOffset + i + 1,
      options.backend,
      limits.include,
      cfNetworkConnections,
      openingOutcomes,
      shown,
      originLines,
    );
    if (!parsed) continue;
    entries.push(parsed);
    paired.set(i, parsed);
    identities.set(parsed, windowRecordIdentity(lines[i] ?? '', parsed));
    // The original task ID, held before any display masking reaches the entry's packetId.
    if (parsed.packetId !== undefined) taskIds.set(parsed, parsed.packetId);
  }
  if (shown) pushOpeningShownValues(lines, paired, shown);
  return { entries, unnamedRequestIds, originLines, identities, taskIds };
}

function addWindowEntry(
  lines: readonly string[],
  lineIndex: number,
  lineNumber: number,
  backend: LogBackend | undefined,
  include: NetworkDump['include'],
  cfNetworkConnections: CfNetworkConnectionIndex | undefined,
  openingOutcomes: ReadonlyMap<number, CfNetworkOutcome> | undefined,
  shown: ShownValue[] | undefined,
  originLines: Map<NetworkEntry, number>,
): NetworkEntry | null {
  if (!lines[lineIndex]?.trim()) return null;
  return parseNetworkLine(
    lines,
    lineIndex,
    lineNumber,
    backend,
    include,
    cfNetworkConnections,
    openingOutcomes,
    shown,
    originLines,
  );
}

/** An opening whose line kept no entry still meets the rules: a matched URL suppresses the origins tasks borrow. */
function pushOpeningShownValues(
  lines: readonly string[],
  paired: ReadonlyMap<number, NetworkEntry>,
  shown: ShownValue[],
): void {
  for (const [lineIndex, url] of indexOpeningUrls(lines)) {
    shown.push({ kind: 'opening', text: url, lineIndex, entry: paired.get(lineIndex) });
  }
}

/** The scan-private merge key: a digest of one writer-redacted record and its metadata. */
function windowRecordIdentity(line: string, entry: NetworkEntry): string {
  return scanIdentity(`${line.trim()}\n${networkEntryMetadata(entry)}`);
}

function scanIdentity(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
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
  lines: readonly string[],
  lineIndex: number,
  lineNumber: number,
  backend: LogBackend | undefined,
  include: NetworkDump['include'],
  cfNetworkConnections: CfNetworkConnectionIndex | undefined,
  openingOutcomes: ReadonlyMap<number, CfNetworkOutcome> | undefined,
  shown: ShownValue[] | undefined,
  originLines: Map<NetworkEntry, number>,
): NetworkEntry | null {
  const line = lines[lineIndex]?.trim();
  if (!line) return null;
  const maybeJson = parseEmbeddedNetworkJson(line);
  const opened = parseNetworkIdentity(line, maybeJson);
  const outcome = opened ? openingOutcomes?.get(lineIndex) : undefined;
  const identity =
    (opened && outcome ? { ...opened, ...outcome } : opened) ??
    (cfNetworkConnections
      ? parseCfNetworkReusedTaskIdentity(line, cfNetworkConnections, lineIndex)
      : null);
  if (!identity) return null;
  const { originLine, ...fields } = identity;
  const result: NetworkEntry = {
    ...fields,
    timestamp: parseNetworkTimestamp(line),
    packetId: fields.packetId ?? parseAndroidPacketId(line) ?? undefined,
    durationMs: fields.durationMs ?? parseAndroidDurationMs(line) ?? undefined,
    raw: line,
    line: lineNumber,
  };
  if (backend === 'android') enrichNetworkEntryFromAndroidLines(result, lines, lineIndex);
  applyNetworkProjection(result, line, maybeJson, include, shown);
  if (shown) {
    collectShownValues(result, line, maybeJson, shown);
    if (originLine !== undefined) originLines.set(result, originLine);
  }
  return result;
}

type NetworkIdentity = Readonly<{
  method?: string;
  url: string;
  status?: number;
  durationMs?: number;
  pathUnavailable?: boolean;
  packetId?: string;
  /** The opening line this identity's URL came from; it never reaches the entry. */
  originLine?: number;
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

function applyNetworkProjection(
  result: NetworkEntry,
  line: string,
  maybeJson: Record<string, unknown> | null,
  include: NetworkDump['include'],
  shown?: ShownValue[],
): void {
  if (includesHeaders(include)) {
    const headers = readNetworkHeaders(line, maybeJson);
    if (headers) result.headers = headers;
  }
  if (includesBody(include)) {
    const requestBody = readNetworkBody(line, maybeJson, REQUEST_BODY_JSON_KEYS);
    // An empty shown body is no body: the field stays absent, as it is for no selection.
    if (requestBody?.text) {
      result.requestBody = requestBody.text;
      if (shown) {
        collectStructuredValueLeaves(requestBody.selected, 'requestBody', result, shown);
      }
    }
    const responseBody = readNetworkBody(line, maybeJson, RESPONSE_BODY_JSON_KEYS);
    if (responseBody?.text) {
      result.responseBody = responseBody.text;
      if (shown) {
        collectStructuredValueLeaves(responseBody.selected, 'responseBody', result, shown);
      }
    }
  }
}

/**
 * The leaves of the structured value the body reader selected. An inline raw-field match holds
 * no structured value: there is nothing to walk.
 */
function collectStructuredValueLeaves(
  selected: unknown,
  field: ShownStringField,
  entry: NetworkEntry,
  shown: ShownValue[],
): void {
  if (selected !== null && typeof selected === 'object') {
    collectObjectLeaves(selected, field, entry, shown, 0);
  }
}

/** The shown texts cut to the payload cap, after the rules have met them whole. */
function truncateNetworkEntry(entry: NetworkEntry, maxPayloadChars: number): void {
  entry.raw = truncate(entry.raw, maxPayloadChars);
  if (entry.headers !== undefined) entry.headers = truncate(entry.headers, maxPayloadChars);
  if (entry.requestBody !== undefined) {
    entry.requestBody = truncate(entry.requestBody, maxPayloadChars);
  }
  if (entry.responseBody !== undefined) {
    entry.responseBody = truncate(entry.responseBody, maxPayloadChars);
  }
}

/** The entry fields a rule can meet as shown text; numbers are met as their decimal spelling. */
const SHOWN_STRING_FIELDS = [
  'method',
  'url',
  'headers',
  'requestBody',
  'responseBody',
  'packetId',
  'timestamp',
] as const;
const SHOWN_NUMBER_FIELDS = ['status', 'durationMs'] as const;

type ShownStringField = (typeof SHOWN_STRING_FIELDS)[number];
type ShownField = ShownStringField | (typeof SHOWN_NUMBER_FIELDS)[number];

/**
 * One value the projection shows, meeting the rules before truncation:
 * - `field` — an entry field's shown text; a match replaces it, or withholds a number.
 * - `leaf` — a decoded string inside shown structured headers or bodies; a match masks the
 *   containing field whole, since the serialization shows the leaf only inside it.
 * - `opaque` — a leaf past the depth the serialization still shows; the check cannot reach it,
 *   so the field fails closed.
 * - `raw` — the record's own trimmed view; a match masks the raw whole.
 * - `opening` — the URL a CFNetwork connection opening names; a match masks the opening's raw
 *   and suppresses the origins its tasks borrow.
 */
type ShownValue =
  | Readonly<{ kind: 'field'; entry: NetworkEntry; field: ShownField; text: string }>
  | Readonly<{ kind: 'leaf'; entry: NetworkEntry; field: ShownStringField; text: string }>
  | Readonly<{ kind: 'opaque'; entry: NetworkEntry; field: ShownStringField }>
  | Readonly<{ kind: 'raw'; entry: NetworkEntry; text: string }>
  | Readonly<{ kind: 'opening'; text: string; lineIndex: number; entry?: NetworkEntry }>;

/** The JSON keys the header and body readers hold their values under. */
const HEADER_JSON_KEYS = ['headers', 'requestHeaders', 'responseHeaders'] as const;
const REQUEST_BODY_JSON_KEYS = ['requestBody', 'body', 'payload', 'request'] as const;
const RESPONSE_BODY_JSON_KEYS = ['responseBody', 'response'] as const;
/**
 * How deep a structured value's string leaves are collected. The serialization shows a value at
 * any depth, so a leaf past this bound is not skipped: the containing field fails closed.
 */
const SHOWN_LEAF_DEPTH = 8;

function collectShownValues(
  entry: NetworkEntry,
  line: string,
  maybeJson: Record<string, unknown> | null,
  shown: ShownValue[],
): void {
  shown.push({ kind: 'raw', entry, text: line });
  for (const field of SHOWN_STRING_FIELDS) {
    const value = entry[field];
    if (typeof value === 'string' && value.length > 0) {
      shown.push({ kind: 'field', entry, field, text: value });
    }
  }
  for (const field of SHOWN_NUMBER_FIELDS) {
    const value = entry[field];
    if (typeof value === 'number') shown.push({ kind: 'field', entry, field, text: String(value) });
  }
  if (maybeJson === null) return;
  // The whole-field check cannot meet a rule anchored to one decoded string inside the
  // serialization, so the selected header value's leaves meet it in their own right. The body
  // leaves travel with the reader's own selection, collected where the projection reads them.
  if (typeof entry.headers === 'string') {
    collectSelectedLeaves(
      maybeJson,
      HEADER_JSON_KEYS,
      (value) => value !== undefined && value !== null,
      entry,
      'headers',
      shown,
    );
  }
}

/**
 * The leaves of the one header value the reader selects — the first non-nullish key, on the
 * reader's own precedence — so a leaf match belongs to the shown field and no other.
 */
function collectSelectedLeaves(
  json: Record<string, unknown>,
  keys: readonly string[],
  held: (value: unknown) => boolean,
  entry: NetworkEntry,
  field: ShownStringField,
  shown: ShownValue[],
): void {
  for (const key of keys) {
    const value = json[key];
    if (!held(value)) continue;
    if (value !== null && typeof value === 'object') {
      collectObjectLeaves(value, field, entry, shown, 0);
    }
    return;
  }
}

function collectObjectLeaves(
  value: unknown,
  field: ShownStringField,
  entry: NetworkEntry,
  shown: ShownValue[],
  depth: number,
): void {
  // The serialization shows the whole value at any depth, so a leaf past the walk's bound is
  // not skipped: the containing field fails closed. Every leaf the walk reaches — the empty
  // spelling included — meets the rules like any other shown string.
  if (depth >= SHOWN_LEAF_DEPTH) {
    shown.push({ kind: 'opaque', entry, field });
    return;
  }
  if (typeof value === 'string') {
    shown.push({ kind: 'leaf', entry, field, text: value });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectObjectLeaves(item, field, entry, shown, depth + 1);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) {
      collectObjectLeaves(nested, field, entry, shown, depth + 1);
    }
  }
}

/** The URL each line's CFNetwork connection opening names, exactly what the connection index reads. */
function indexOpeningUrls(lines: readonly string[]): Map<number, string> {
  const urls = new Map<number, string>();
  for (const [lineIndex, line] of lines.entries()) {
    const match = CFNETWORK_CONNECTION_URL.exec(line);
    if (match?.[2]) urls.set(lineIndex, match[2]);
  }
  return urls;
}

/**
 * The rules' results over the shown values: a matched field takes the redacted text or, a
 * number, is withheld; a matched leaf masks its containing field whole; a value the walk cannot
 * check — an opaque leaf — fails its field closed without a check to run; any matched value
 * masks the record's raw whole — including a match whose replacement equals the text it covers.
 * A matched opening URL suppresses the origins its tasks borrow; a suppressed task counts as
 * unnamed under its original ID, as one that resolved no origin does.
 */
type ShownMatches = {
  matchedOpenings: Set<number>;
  maskRaw: Set<NetworkEntry>;
  maskedFields: Map<NetworkEntry, Set<ShownField>>;
  fieldResults: Array<{ entry: NetworkEntry; field: ShownField; text: string }>;
};

function applyShownValueChecks(
  scanned: ScannedNetworkWindow,
  shown: readonly ShownValue[],
  checked: readonly BoundedRedactionResult[],
): void {
  const matches: ShownMatches = {
    matchedOpenings: new Set(),
    maskRaw: new Set(),
    maskedFields: new Map(),
    fieldResults: [],
  };
  collectShownValueMatches(shown, checked, matches);
  applyMatchedShownValues(scanned, matches);
}

/** The matches the rules left on the shown values, collected before anything is applied. */
function collectShownValueMatches(
  shown: readonly ShownValue[],
  checked: readonly BoundedRedactionResult[],
  matches: ShownMatches,
): void {
  let checkIndex = 0;
  for (const value of shown) {
    if (value.kind === 'opaque') {
      maskShownField(matches.maskedFields, value.entry, value.field);
      matches.maskRaw.add(value.entry);
      continue;
    }
    const result = checked[checkIndex++];
    if (!result?.matched) continue;
    switch (value.kind) {
      case 'opening': {
        matches.matchedOpenings.add(value.lineIndex);
        if (value.entry !== undefined) matches.maskRaw.add(value.entry);
        continue;
      }
      case 'leaf': {
        maskShownField(matches.maskedFields, value.entry, value.field);
        matches.maskRaw.add(value.entry);
        continue;
      }
      case 'raw': {
        matches.maskRaw.add(value.entry);
        continue;
      }
      case 'field': {
        matches.maskRaw.add(value.entry);
        matches.fieldResults.push({ entry: value.entry, field: value.field, text: result.text });
        continue;
      }
    }
  }
}

/**
 * The whole-field masks apply after the field results, whatever the collection order was: a
 * matched leaf, or a leaf the walk cannot reach, fails the field closed, and the field's own
 * serialization — even partly redacted — must not overwrite that mask and re-expose the leaf.
 */
function applyMatchedShownValues(scanned: ScannedNetworkWindow, matches: ShownMatches): void {
  for (const { entry, field, text } of matches.fieldResults) {
    if (matches.maskedFields.get(entry)?.has(field)) continue;
    (entry as unknown as Record<string, unknown>)[field] = isShownNumberField(field)
      ? undefined
      : text;
  }
  for (const [entry, fields] of matches.maskedFields) {
    const slot = entry as unknown as Record<string, unknown>;
    for (const field of fields) slot[field] = REDACTED;
  }
  if (matches.matchedOpenings.size > 0) suppressBorrowedOrigins(scanned, matches.matchedOpenings);
  for (const entry of matches.maskRaw) entry.raw = REDACTED;
}

function maskShownField(
  maskedFields: Map<NetworkEntry, Set<ShownField>>,
  entry: NetworkEntry,
  field: ShownField,
): void {
  const fields = maskedFields.get(entry);
  if (fields) fields.add(field);
  else maskedFields.set(entry, new Set([field]));
}

function isShownNumberField(field: ShownField): boolean {
  return (SHOWN_NUMBER_FIELDS as readonly string[]).includes(field);
}

function suppressBorrowedOrigins(
  scanned: ScannedNetworkWindow,
  matchedOpenings: ReadonlySet<number>,
): void {
  const kept: NetworkEntry[] = [];
  for (const entry of scanned.entries) {
    const originLine = scanned.originLines.get(entry);
    if (originLine === undefined || !matchedOpenings.has(originLine)) {
      kept.push(entry);
      continue;
    }
    // The original task ID, not the display mask: unnamed bookkeeping reconciles on originals.
    const taskId = scanned.taskIds.get(entry) ?? entry.packetId;
    if (taskId !== undefined && !scanned.unnamedRequestIds.includes(taskId)) {
      scanned.unnamedRequestIds.push(taskId);
    }
  }
  scanned.entries.length = 0;
  scanned.entries.push(...kept);
}

function includesHeaders(include: NetworkDump['include']): boolean {
  return include === 'headers' || include === 'all';
}

function includesBody(include: NetworkDump['include']): boolean {
  return include === 'body' || include === 'all';
}

function networkEntryKey(entry: NetworkEntry): string {
  return `${networkEntryMetadata(entry)}|${entry.raw}`;
}

/** The entry's key metadata: the dedup key components beside the record. */
function networkEntryMetadata(entry: NetworkEntry): string {
  return `${entry.timestamp ?? ''}|${entry.method ?? ''}|${entry.url}|${entry.status ?? ''}`;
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
  const resolved = key === undefined ? undefined : resolveCfNetworkOrigin(index, key, lineIndex);
  if (!resolved) return null;
  return {
    url: resolved.origin,
    status: readCfNetworkStatus(fields.get('response_status')),
    durationMs: readCfNetworkCount(fields.get('transaction_duration_ms')),
    pathUnavailable: true,
    packetId: cfNetworkTaskId(line),
    originLine: resolved.lineIndex,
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
): Readonly<{ origin: string; lineIndex: number }> | undefined {
  const openings = index.get(key);
  if (!openings) return undefined;
  let resolved: Readonly<{ origin: string; lineIndex: number }> | undefined;
  for (const opening of openings) {
    if (opening.lineIndex > lineIndex) break;
    resolved = { origin: opening.origin, lineIndex: opening.lineIndex };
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
