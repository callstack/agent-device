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
    identities: Object.freeze(retainedKeys(identities, entries)),
    taskIds: Object.freeze(retainedKeys(taskIds, entries)),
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
 * redaction first; the scan then meets the same rules, through the bounded worker, on every
 * value the projection shows before truncation. A batch the rules cannot finish refuses the
 * window rather than showing text they did not protect.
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
  // A window without its redacted text is refused like a batch that failed: nothing stands in
  // for text the rules did not finish protecting.
  const windowText = redacted?.[0]?.text;
  if (windowText === undefined) throw appLogRedactionIncompleteError();
  const window = scanWindowLines(windowText, limits.maxScanLines);
  const shown: ShownValue[] = [];
  const scanned = scanNetworkWindow(
    window.lines,
    options,
    limits,
    limits.lineNumberOffset + window.startIndex,
    shown,
  );
  // The opaque markers carry no text to check; every other shown value meets the rules, and
  // every one of them stands or falls with an answer the rules gave it.
  const checkable = shown.filter((value): value is CheckableShownValue => value.kind !== 'opaque');
  const checked = await redactAppLogTextsBounded(
    checkable.map((value) => ({ text: value.text, complete: false })),
    patterns,
  );
  if (checked === undefined || checked.length !== checkable.length) {
    throw appLogRedactionIncompleteError();
  }
  applyShownValueChecks(scanned, shown, checkable, checked);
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
    identities: retainedKeys(scanned.identities, entries),
    taskIds: retainedKeys(scanned.taskIds, entries),
  });
}

/**
 * The scan's private keys narrowed to the entries the dump carries: a record the limit or
 * suppression dropped leaves no full payload behind in the public maps.
 */
function retainedKeys<K>(
  keys: ReadonlyMap<NetworkEntry, K>,
  entries: readonly NetworkEntry[],
): Map<NetworkEntry, K> {
  const retained = new Map<NetworkEntry, K>();
  for (const entry of entries) {
    const key = keys.get(entry);
    if (key !== undefined) retained.set(entry, key);
  }
  return retained;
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
    // The unredacted scan stops at the limit; the boundary scan collects the whole window.
    if (!shown && entries.length >= limits.maxEntries) break;
    const parsed = parseNetworkLine(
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
    identities.set(parsed, windowRecordIdentity(parsed));
    if (parsed.packetId !== undefined) taskIds.set(parsed, parsed.packetId);
  }
  if (shown) pushOpeningShownValues(lines, paired, shown);
  return { entries, unnamedRequestIds, originLines, identities, taskIds };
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
function windowRecordIdentity(entry: NetworkEntry): string {
  return scanIdentity(`${entry.raw}\n${networkEntryMetadata(entry)}`);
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
    collectShownValues(result, shown);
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
    if (headers?.text) {
      result.headers = headers.text;
      if (shown) {
        collectStructuredValueLeaves(headers.selected, 'headers', result, shown);
      }
    }
  }
  if (includesBody(include)) {
    const requestBody = readNetworkBody(line, maybeJson, REQUEST_BODY_JSON_KEYS);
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
  if (entry.requestBody !== undefined)
    entry.requestBody = truncate(entry.requestBody, maxPayloadChars);
  if (entry.responseBody !== undefined)
    entry.responseBody = truncate(entry.responseBody, maxPayloadChars);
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
 *   containing field whole.
 * - `opaque` — a leaf past the depth the serialization still shows; the field fails closed.
 * - `raw` — the record's own trimmed view; a match masks the raw whole.
 * - `opening` — a CFNetwork opening URL; a match masks the opening's raw and suppresses the
 *   origins its tasks borrow.
 */
type ShownValue =
  | Readonly<{ kind: 'field'; entry: NetworkEntry; field: ShownField; text: string }>
  | Readonly<{ kind: 'leaf'; entry: NetworkEntry; field: ShownStringField; text: string }>
  | Readonly<{ kind: 'opaque'; entry: NetworkEntry; field: ShownStringField }>
  | Readonly<{ kind: 'raw'; entry: NetworkEntry; text: string }>
  | Readonly<{ kind: 'opening'; text: string; lineIndex: number; entry?: NetworkEntry }>;

/** The JSON keys the body readers hold their values under. */
const REQUEST_BODY_JSON_KEYS = ['requestBody', 'body', 'payload', 'request'] as const;
const RESPONSE_BODY_JSON_KEYS = ['responseBody', 'response'] as const;
/** How deep leaves are collected; a leaf past the bound fails its field closed. */
const SHOWN_LEAF_DEPTH = 8;

/**
 * The shown texts of one scanned record, before truncation: the record's own view and each
 * string field it carries. Structured leaves travel with the reader's own selection, collected
 * where the projection reads them.
 */
function collectShownValues(entry: NetworkEntry, shown: ShownValue[]): void {
  shown.push({ kind: 'raw', entry, text: entry.raw });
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
}

function collectObjectLeaves(
  value: unknown,
  field: ShownStringField,
  entry: NetworkEntry,
  shown: ShownValue[],
  depth: number,
): void {
  // The serialization shows the whole value at any depth: a leaf past the walk's bound fails
  // its field closed; every leaf the walk reaches — the empty spelling included — meets the rules.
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

/** The shown values that meet the rules as text: every kind but the opaque marker. */
type CheckableShownValue = Exclude<ShownValue, { kind: 'opaque' }>;

/**
 * One shown field's decision: the field's own result replaces its shown text or withholds a
 * matched number, and the whole-field mask a matched leaf or an unreachable depth won is
 * terminal — no later result rewrites it, whatever order the answers arrive in.
 */
type ShownFieldDecision =
  | Readonly<{ kind: 'set'; value: string | undefined }>
  | Readonly<{ kind: 'mask' }>;

/**
 * What the rules decided about the shown surface, collected before anything is applied: one
 * monotonic decision per shown field, the records whose raw withholds whole, and the openings
 * whose matched URLs suppress the origins their tasks borrow.
 */
type ShownDecisions = {
  fields: Map<NetworkEntry, Map<ShownField, ShownFieldDecision>>;
  maskedRaw: Set<NetworkEntry>;
  matchedOpenings: Set<number>;
};

/**
 * The shown surface meets the rules before anything is applied: an opaque marker fails its
 * field closed, and every answer pairs with the value it checked. The caller refuses a short
 * answer, so every checked value carries its result.
 */
function applyShownValueChecks(
  scanned: ScannedNetworkWindow,
  shown: readonly ShownValue[],
  checkable: readonly CheckableShownValue[],
  checked: readonly BoundedRedactionResult[],
): void {
  const decisions: ShownDecisions = {
    fields: new Map(),
    maskedRaw: new Set(),
    matchedOpenings: new Set(),
  };
  for (const value of shown) {
    if (value.kind === 'opaque') {
      decideShownField(decisions, value.entry, value.field, { kind: 'mask' });
      decisions.maskedRaw.add(value.entry);
    }
  }
  checkable.forEach((value, index) => {
    const result = checked[index];
    if (result?.matched) recordShownMatch(decisions, value, result);
  });
  applyShownDecisions(scanned, decisions);
}

/** One matched shown value's decision: its field takes the answer, and the record's raw withholds. */
function recordShownMatch(
  decisions: ShownDecisions,
  value: CheckableShownValue,
  result: BoundedRedactionResult,
): void {
  if (value.kind === 'field') {
    decideShownField(decisions, value.entry, value.field, {
      kind: 'set',
      value: isShownNumberField(value.field) ? undefined : result.text,
    });
  } else if (value.kind === 'leaf') {
    decideShownField(decisions, value.entry, value.field, { kind: 'mask' });
  } else if (value.kind === 'opening') {
    decisions.matchedOpenings.add(value.lineIndex);
  }
  // Any match withholds the record's raw whole; an opening that kept no entry withholds nothing.
  if (value.entry !== undefined) decisions.maskedRaw.add(value.entry);
}

/** Records one field decision; the whole-field mask, once won, is never rewritten. */
function decideShownField(
  decisions: ShownDecisions,
  entry: NetworkEntry,
  field: ShownField,
  decision: ShownFieldDecision,
): void {
  const fields = decisions.fields.get(entry) ?? new Map<ShownField, ShownFieldDecision>();
  decisions.fields.set(entry, fields);
  if (fields.get(field)?.kind === 'mask') return;
  fields.set(field, decision);
}

/** Writes the decisions: each field's final decision, the openings' suppression, and the raws. */
function applyShownDecisions(scanned: ScannedNetworkWindow, decisions: ShownDecisions): void {
  for (const [entry, fields] of decisions.fields) {
    for (const [field, decision] of fields) {
      writeShownField(entry, field, decision.kind === 'mask' ? REDACTED : decision.value);
    }
  }
  if (decisions.matchedOpenings.size > 0) {
    suppressBorrowedOrigins(scanned, decisions.matchedOpenings);
  }
  for (const entry of decisions.maskedRaw) entry.raw = REDACTED;
}

/**
 * The one write a field decision makes: the field names the slot it decided, and a withheld
 * number is the absence its decimal spelling stood for.
 */
function writeShownField(entry: NetworkEntry, field: ShownField, value: string | undefined): void {
  (entry as Record<string, unknown>)[field] = value;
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
