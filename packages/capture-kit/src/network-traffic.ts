import { createHash } from 'node:crypto';
import type {
  NetworkDump,
  NetworkDumpParserOptions,
} from '@agent-device/contracts/network-traffic';
import type { NetworkDumpInput, NetworkRuntimeHost } from '@agent-device/contracts/network-runtime';
import type { LogBackend, NetworkEntry } from '@agent-device/contracts/observability';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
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
  type NetworkFieldRead,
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
 * A scan's public dump beside the identities behind `unnamedRequests` and `identities`: they
 * reconcile two scan windows, track the log rather than the caller's entry limit, and sit beside
 * the dump so a route returning `scan.dump` cannot carry them out by accident.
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
 * The redacted scan: the window takes the writer's own redaction first, then the same rules,
 * through the bounded worker, on every value the projection shows before truncation. A batch the
 * rules cannot finish refuses the window rather than showing text they did not protect.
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

/**
 * The host surface a recent-window scan reads: the environment's redaction rules and the recent
 * app-log window.
 */
type RecentNetworkScanHost = Readonly<{
  hostEnvironment: HostEnvironment;
  appLogs: Pick<NetworkRuntimeHost['appLogs'], 'readRecent'>;
}>;

/**
 * The one recent-window read every dump producer calls: the environment's rules resolve before
 * the window is read — an invalid rule refuses before any query — and the window takes the
 * render boundary. The patterns return for the caller's recovery scans.
 */
export async function readRecentNetworkScan(
  input: NetworkDumpInput,
  host: RecentNetworkScanHost,
  backend: LogBackend,
): Promise<Readonly<{ scan: NetworkScan; patterns: readonly RegExp[] }>> {
  // The rules module stays a lazy edge, like the scan's own imports.
  const { resolveAppLogRedactionPatterns } = await import('./capture-admission/app-log-files.ts');
  const patterns = resolveAppLogRedactionPatterns(host.hostEnvironment.env);
  const recent = await host.appLogs.readRecent(input, input.maxScanLines);
  const scan = await readNetworkScan(
    recent.text,
    {
      ...input,
      path: recent.path,
      exists: recent.exists,
      lineNumberOffset: recent.skippedLines,
      backend,
    },
    patterns,
  );
  return { scan, patterns };
}

function finalizeNetworkScan(
  options: NetworkDumpParserOptions,
  limits: ScanLimits,
  window: ScannedWindow,
  scanned: ScannedNetworkWindow,
): NetworkScan {
  // Suppression drops masked-opening borrowers before the limit counts the newest survivors.
  let entries = scanned.entries;
  if (scanned.matchedOpenings.size > 0) {
    entries = entries.filter((entry) => {
      const originLine = scanned.originLines.get(entry);
      return originLine === undefined || !scanned.matchedOpenings.has(originLine);
    });
  }
  const kept = entries.slice(0, limits.maxEntries);
  for (const entry of kept) truncateNetworkEntry(entry, limits.maxPayloadChars);
  // One pass counts unnamed tasks past the bound too: no opening resolved, or a masked one.
  const unnamedRequestIds =
    scanned.cfNetworkConnections === undefined
      ? []
      : collectUnnamedCfNetworkTasks(
          window.lines,
          scanned.cfNetworkConnections,
          scanned.matchedOpenings,
        );
  return Object.freeze({
    dump: Object.freeze({
      path: options.path,
      exists: true,
      scannedLines: window.lines.length,
      matchedLines: kept.length,
      entries: Object.freeze(kept),
      unnamedRequests: unnamedRequestIds.length,
      include: limits.include,
      limits: Object.freeze({
        maxEntries: limits.maxEntries,
        maxPayloadChars: limits.maxPayloadChars,
        maxScanLines: limits.maxScanLines,
      }),
    }),
    unnamedRequestIds: Object.freeze(unnamedRequestIds),
    identities: retainedKeys(scanned.identities, kept),
    taskIds: retainedKeys(scanned.taskIds, kept),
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

type ScannedNetworkWindow = {
  readonly entries: NetworkEntry[];
  /** The opening line each origin-derived entry resolved its URL from. */
  readonly originLines: Map<NetworkEntry, number>;
  readonly identities: Map<NetworkEntry, string>;
  readonly taskIds: Map<NetworkEntry, string>;
  readonly cfNetworkConnections: CfNetworkConnectionIndex | undefined;
  /** The masked opening lines the applied decisions recorded; the unnamed accounting reads them. */
  matchedOpenings: Set<number>;
};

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
  const originLines = new Map<NetworkEntry, number>();
  const identities = new Map<NetworkEntry, string>();
  const taskIds = new Map<NetworkEntry, string>();
  const entries: NetworkEntry[] = [];
  // originLines fills only with shown, so the parse bound doubles as the unredacted limit: once
  // the entries suppression cannot remove alone fill it, older entries can never render.
  let i = lines.length - 1;
  for (; i >= 0 && entries.length - originLines.size < limits.maxEntries; i -= 1) {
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
    if (shown) collectOpeningShownValue(lines[i], i, parsed, shown);
    if (!parsed) continue;
    entries.push(parsed);
    identities.set(parsed, windowRecordIdentity(parsed));
    if (parsed.packetId !== undefined) taskIds.set(parsed, parsed.packetId);
  }
  // A scan that can suppress keeps meeting the lines the bound skipped: their opening URLs
  // mask the origins kept entries borrow.
  if (shown && cfNetworkConnections?.size) {
    for (; i >= 0; i -= 1) collectOpeningShownValue(lines[i], i, null, shown);
  }
  return {
    entries,
    originLines,
    identities,
    taskIds,
    cfNetworkConnections,
    matchedOpenings: new Set(),
  };
}

/**
 * The line's CFNetwork opening URL meets the rules exactly as the connection index reads it;
 * the line's own entry, when it kept one, rides along to mask with the opening.
 */
function collectOpeningShownValue(
  line: string | undefined,
  lineIndex: number,
  entry: NetworkEntry | null,
  shown: ShownValue[],
): void {
  const url = line === undefined ? undefined : CFNETWORK_CONNECTION_URL.exec(line)?.[2];
  if (url) shown.push({ kind: 'opening', text: url, lineIndex, entry: entry ?? undefined });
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
  if (backend === 'android') {
    enrichNetworkEntryFromAndroidLines(result, lines, lineIndex, (candidate, forward) =>
      isDifferentAndroidRequest(result, candidate, forward),
    );
  }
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

const NON_ENTRY_PREFIX = /\b(?:headers?|body|payload|requestBody|responseBody)["'=: ]+/i;

function isDifferentAndroidRequest(
  current: NetworkEntry,
  line: string,
  forward: boolean,
): boolean {
  const maybeJson = parseEmbeddedNetworkJson(line);
  const text = maybeJson ? line.slice(0, line.indexOf('{')) : line;
  if (maybeJson && NON_ENTRY_PREFIX.test(text)) return false;
  const url = parseNetworkUrl(text, maybeJson);
  if (!url) return false;
  const method = parseNetworkMethod(text, maybeJson);
  const status = parseNetworkStatus(text, maybeJson);
  if (!maybeJson && !method.explicit && status === undefined) {
    if (
      !/\b(?:url|requestUrl|request|response)["'=: ]+https?:\/\//i.test(text) ||
      NON_ENTRY_PREFIX.test(text)
    ) {
      return false;
    }
  }
  return !(
    forward &&
    current.status === undefined &&
    status !== undefined &&
    url === current.url &&
    (method.value === undefined || current.method === undefined || method.value === current.method)
  );
}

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
    assignProjectedField(result, 'headers', readNetworkHeaders(line, maybeJson), shown);
  }
  if (includesBody(include)) {
    assignProjectedField(
      result,
      'requestBody',
      readNetworkBody(line, maybeJson, REQUEST_BODY_JSON_KEYS),
      shown,
    );
    assignProjectedField(
      result,
      'responseBody',
      readNetworkBody(line, maybeJson, RESPONSE_BODY_JSON_KEYS),
      shown,
    );
  }
}

/**
 * The one write the projection makes: the reader's text stands as the shown field, and the
 * structured value it selected meets the rules leaf by leaf.
 */
function assignProjectedField(
  result: NetworkEntry,
  field: 'headers' | 'requestBody' | 'responseBody',
  read: NetworkFieldRead | undefined,
  shown: ShownValue[] | undefined,
): void {
  if (!read?.text) return;
  result[field] = read.text;
  const { selected } = read;
  if (shown === undefined || selected === null || typeof selected !== 'object') return;
  collectObjectLeaves(selected, field, result, shown, 0);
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

/** The shown texts of a record before truncation; structured leaves ride the reader's selection. */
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

/** The shown values that meet the rules as text: every kind but the opaque marker. */
type CheckableShownValue = Exclude<ShownValue, { kind: 'opaque' }>;

/**
 * One shown string field's decision: the field's own result replaces its shown text, or the
 * whole-field mask a matched leaf or an unreachable depth won — terminal in either collection
 * order, whatever order the answers arrive in.
 */
type ShownFieldDecision = Readonly<{ kind: 'set'; value: string }> | Readonly<{ kind: 'mask' }>;

/**
 * What the rules decided about the shown surface: one monotonic decision per shown string field,
 * and the openings whose matched URLs suppress the origins their tasks borrow.
 */
type ShownDecisions = {
  fields: Map<NetworkEntry, Map<ShownStringField, ShownFieldDecision>>;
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
  const decisions: ShownDecisions = { fields: new Map(), matchedOpenings: new Set() };
  for (const value of shown) {
    if (value.kind !== 'opaque') continue;
    decideShownField(decisions, value.entry, value.field, { kind: 'mask' });
    value.entry.raw = REDACTED;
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
    if (isShownNumberField(value.field)) {
      // A matched number is withheld: the absence its decimal spelling stood for.
      if (value.field === 'status') value.entry.status = undefined;
      else value.entry.durationMs = undefined;
    } else {
      decideShownField(decisions, value.entry, value.field, { kind: 'set', value: result.text });
    }
  } else if (value.kind === 'leaf') {
    decideShownField(decisions, value.entry, value.field, { kind: 'mask' });
  } else if (value.kind === 'opening') {
    decisions.matchedOpenings.add(value.lineIndex);
  }
  // Any match withholds the record's raw whole; an opening that kept no entry withholds nothing.
  if (value.entry !== undefined) value.entry.raw = REDACTED;
}

/** Records one field decision; the whole-field mask, once won, is never rewritten. */
function decideShownField(
  decisions: ShownDecisions,
  entry: NetworkEntry,
  field: ShownStringField,
  decision: ShownFieldDecision,
): void {
  const fields = decisions.fields.get(entry) ?? new Map<ShownStringField, ShownFieldDecision>();
  decisions.fields.set(entry, fields);
  if (fields.get(field)?.kind === 'mask') return;
  fields.set(field, decision);
}

/** Writes the decisions: each field's final decision, and the masked openings the accounting reads. */
function applyShownDecisions(scanned: ScannedNetworkWindow, decisions: ShownDecisions): void {
  for (const [entry, fields] of decisions.fields) {
    for (const [field, decision] of fields) {
      entry[field] = decision.kind === 'mask' ? REDACTED : decision.value;
    }
  }
  scanned.matchedOpenings = decisions.matchedOpenings;
}

function isShownNumberField(field: ShownField): field is (typeof SHOWN_NUMBER_FIELDS)[number] {
  return (SHOWN_NUMBER_FIELDS as readonly string[]).includes(field);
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
 * CFNetwork logs a request URL only on the connection-opening line; a reused task's summary
 * carries status, timing, and byte counts but no URL, so resolving it against the connection it
 * reused recovers the origin. The request path is not in the log at all.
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
  matchedOpenings: ReadonlySet<number>,
): string[] {
  const unnamed = new Set<string>();
  for (const [lineIndex, line] of lines.entries()) {
    const task = unnamedCfNetworkTaskOn(line, index, lineIndex, matchedOpenings);
    if (task !== undefined) unnamed.add(task);
  }
  return [...unnamed];
}

/** The identity of a reused task on this line whose origin it cannot show: it resolves to no opening, or to a masked one. */
function unnamedCfNetworkTaskOn(
  line: string,
  index: CfNetworkConnectionIndex,
  lineIndex: number,
  matchedOpenings: ReadonlySet<number>,
): string | undefined {
  if (!line.includes('summary for task')) return undefined;
  const summary = CFNETWORK_TASK_SUMMARY.exec(line);
  if (!summary) return undefined;
  const fields = readCfNetworkSummaryFields(summary[1] as string);
  if (fields.get('reused') !== '1') return undefined;
  const connection = fields.get('connection');
  const key = connection === undefined ? undefined : cfNetworkConnectionKey(line, connection);
  const resolved = key === undefined ? undefined : resolveCfNetworkOrigin(index, key, lineIndex);
  if (resolved !== undefined && !matchedOpenings.has(resolved.lineIndex)) return undefined;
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
