import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { escapeTerminalText, redactDiagnosticData } from '@agent-device/kernel/redaction';
import type { JsonValue } from '@agent-device/contracts/client';
import type { DiagnosticsRecordRef } from '@agent-device/kernel/errors';
import type {
  DiagnosticEventInput,
  DiagnosticLevel,
} from '@agent-device/contracts/host-diagnostics';
export type {
  DiagnosticEventInput,
  DiagnosticLevel,
} from '@agent-device/contracts/host-diagnostics';

type DiagnosticEvent = {
  ts: string;
  level: DiagnosticLevel;
  phase: string;
  session?: string;
  requestId?: string;
  command?: string;
  durationMs?: number;
  data?: Record<string, unknown>;
};

type DiagnosticsScopeOptions = {
  session?: string;
  requestId?: string;
  command?: string;
  debug?: boolean;
  flushOnSuccess?: boolean;
  logPath?: string;
  /**
   * Set together with `logPath` whenever that path is a session request
   * diagnostics record — the locator a remote caller fetches the same record
   * by. Both come from one `resolveSessionRequestLog` result, so the path and
   * the locator cannot name different records (#1801).
   */
  logRecord?: DiagnosticsRecordRef;
  /**
   * The server-chosen name of the record that this scope writes. A scope that opens inside another
   * scope writes to the record of that scope, so it keeps its `recordId`. `requestId` is the
   * caller's tracking id and names no record.
   */
  recordId?: string;
  /**
   * Set for a log that only the host operator reads, such as the daemon log. It names a lease by
   * its id, which the operator needs to end a rented device. Every other scope names a lease by
   * a fingerprint.
   */
  operatorLog?: boolean;
  /** Where Apple runner work that this request starts writes its output. */
  runnerLogPath?: string;
  traceLogPath?: string;
  traceLogWritable?: () => boolean;
  runnerTraceLogWritable?: () => boolean;
};

type DiagnosticsScope = DiagnosticsScopeOptions & {
  diagnosticId: string;
  flushedLogPath?: string;
  events: DiagnosticEvent[];
  liveWrittenEventCount: number;
  // Running per-phase emit tally. Unlike `events`, this is NOT cleared by
  // `flushDiagnosticsToSessionFile`, so consumers (e.g. the agent-cost graft)
  // can count phase occurrences for the whole request even in debug mode where
  // events are streamed out and reset mid-flight.
  phaseCounts: Map<string, number>;
  sensitiveValues: Set<string>;
  ensuredDirectories: Set<string>;
  traceLogClosed?: true;
  // Sorted-longest-first view of `sensitiveValues`, recomputed lazily after a
  // registration invalidates it so replacement order stays deterministic.
  sortedSensitiveValues?: string[];
};

/** Prefixes each diagnostic event that a `--debug` client without a log file writes to stderr. */
export const DIAGNOSTIC_STDERR_PREFIX = '[agent-device][diag] ';

const diagnosticsStorage = new AsyncLocalStorage<DiagnosticsScope>();

export function createRequestId(): string {
  return crypto.randomBytes(8).toString('hex');
}

function createDiagnosticId(): string {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

export async function withDiagnosticsScope<T>(
  options: DiagnosticsScopeOptions,
  fn: () => Promise<T> | T,
): Promise<T> {
  const scope: DiagnosticsScope = {
    recordId: diagnosticsStorage.getStore()?.recordId,
    ...options,
    diagnosticId: createDiagnosticId(),
    events: [],
    liveWrittenEventCount: 0,
    phaseCounts: new Map(),
    sensitiveValues: new Set(),
    ensuredDirectories: new Set(),
  };
  try {
    return await diagnosticsStorage.run(scope, fn);
  } finally {
    scope.traceLogClosed = true;
    scope.traceLogPath = undefined;
    scope.traceLogWritable = undefined;
    scope.runnerTraceLogWritable = undefined;
  }
}

export function updateDiagnosticsScope(options: DiagnosticsScopeOptions): void {
  const scope = diagnosticsStorage.getStore();
  if (!scope) return;
  Object.assign(scope, options);
}

/**
 * Binds a raw trace writer to the current request and trace. A runner can continue through an
 * active caller-owned trace when it has a separate lifetime guard. An inactive binding still
 * suppresses fallback to an unverified session path.
 */
export function captureDiagnosticTraceWriter(
  source: 'request' | 'runner' = 'request',
): ((line: string) => void) | undefined {
  const scope = diagnosticsStorage.getStore();
  if (!scope || !('traceLogPath' in scope)) return undefined;
  const { traceLogPath } = scope;
  const runnerTraceLogWritable = source === 'runner' ? scope.runnerTraceLogWritable : undefined;
  return (line) => {
    const writable = runnerTraceLogWritable?.() ?? activeTracePath(scope) === traceLogPath;
    if (traceLogPath && writable) {
      appendDiagnosticLine(
        scope,
        traceLogPath,
        redactSensitiveString(line, sortedScopeSensitiveValues(scope)),
      );
    }
  };
}

function activeTracePath(scope: DiagnosticsScope): string | undefined {
  if (!scope.traceLogClosed && scope.traceLogPath && scope.traceLogWritable?.() !== false)
    return scope.traceLogPath;
  return undefined;
}

export function getDiagnosticsMeta(): {
  diagnosticId?: string;
  requestId?: string;
  recordId?: string;
  session?: string;
  command?: string;
  debug?: boolean;
  flushOnSuccess?: boolean;
  runnerLogPath?: string;
} {
  const scope = diagnosticsStorage.getStore();
  if (!scope) return {};
  const { diagnosticId, requestId, recordId, session, command, debug, flushOnSuccess } = scope;
  const meta = { diagnosticId, requestId, recordId, session, command, debug, flushOnSuccess };
  return { ...meta, runnerLogPath: scope.runnerLogPath };
}

/** Register a caller-declared literal that must not reach this request's diagnostics. */
export function registerDiagnosticSensitiveValue(value: string): void {
  if (!value) return;
  const scope = diagnosticsStorage.getStore();
  if (!scope) return;
  scope.sensitiveValues.add(value);
  scope.sortedSensitiveValues = undefined;
}

/**
 * Sum the number of diagnostic events emitted in the current scope whose phase
 * is one of `phases`. Backed by the flush-surviving `phaseCounts` tally, so it
 * stays accurate for the whole request even under `--debug` (where `events` is
 * streamed out and reset). Returns 0 when called outside a diagnostics scope.
 */
export function countDiagnosticEventsByPhase(phases: readonly string[]): number {
  const scope = diagnosticsStorage.getStore();
  if (!scope) return 0;
  let total = 0;
  for (const phase of phases) {
    total += scope.phaseCounts.get(phase) ?? 0;
  }
  return total;
}

/** A warning about one on-disk resource, handed to a caller that records it once its log exists. */
export type ResourceDiagnostic = Readonly<{
  phase: string;
  resourcePath: string;
  data: Readonly<Record<string, unknown>>;
}>;

/**
 * Encodes diagnostic data for JSON-only ports, preserving bigints as decimal strings.
 * Performs no redaction; the receiving diagnostics port owns redaction.
 * Throws when serialization fails or the input does not encode as a JSON value.
 */
export function toDiagnosticJson(value: unknown): JsonValue {
  return JSON.parse(stringifyDiagnosticValue(value));
}

function stringifyDiagnosticValue(value: unknown, sensitiveValues: readonly string[] = []): string {
  return JSON.stringify(value, (_key, entry) =>
    typeof entry === 'bigint' || typeof entry === 'string'
      ? replaceSensitiveValues(entry, sensitiveValues)
      : entry,
  );
}

function stringifyDiagnosticEvent(
  event: DiagnosticEvent,
  sensitiveValues: readonly string[] = [],
): string {
  try {
    return stringifyDiagnosticValue(event, sensitiveValues);
  } catch {
    const { data: _data, ...metadata } = event;
    return stringifyDiagnosticValue(
      { ...metadata, data: { reason: 'diagnostic-data-unserializable' } },
      sensitiveValues,
    );
  }
}

export function emitDiagnostic(event: DiagnosticEventInput): void {
  const scope = diagnosticsStorage.getStore();
  if (!scope) return;
  try {
    const payload: DiagnosticEvent = {
      ts: new Date().toISOString(),
      level: event.level ?? 'info',
      phase: event.phase,
      session: scope.session,
      requestId: scope.requestId,
      command: scope.command,
      durationMs: event.durationMs,
      data: event.data ? redactScopeData(scope, event.data) : undefined,
    };
    scope.events.push(payload);
    scope.phaseCounts.set(event.phase, (scope.phaseCounts.get(event.phase) ?? 0) + 1);
    const tracePath = activeTracePath(scope);
    if (!scope.debug && !tracePath) return;
    const fileLine = `${stringifyDiagnosticEvent(payload, sortedScopeSensitiveValues(scope))}\n`;
    if (scope.debug && scope.logPath) {
      appendDiagnosticLine(scope, scope.logPath, fileLine);
      scope.liveWrittenEventCount = scope.events.length;
    }
    if (tracePath) {
      appendDiagnosticLine(scope, tracePath, fileLine);
    }
    if (scope.debug && !scope.logPath && !tracePath) {
      // The file form stays exact; the terminal copy is escaped, and its `\u00NN` form keeps the JSON parseable.
      process.stderr.write(`${DIAGNOSTIC_STDERR_PREFIX}${escapeTerminalText(fileLine)}`);
    }
  } catch {
    // Best-effort diagnostics should not break request flow.
  }
}

export async function withDiagnosticTimer<T>(
  phase: string,
  fn: () => Promise<T> | T,
  data?: Record<string, unknown> | (() => Record<string, unknown>),
  startEvent?: string,
): Promise<T> {
  const now = startEvent ? () => performance.now() : () => Date.now();
  const start = now();
  const eventData = () => (typeof data === 'function' ? data() : data);
  if (startEvent) emitDiagnostic({ phase, data: { ...eventData(), event: startEvent } });
  try {
    const result = await fn();
    emitDiagnostic({
      level: 'info',
      phase,
      durationMs: now() - start,
      data: startEvent ? { ...eventData(), event: 'settled' } : eventData(),
    });
    return result;
  } catch (error) {
    emitDiagnostic({
      level: 'error',
      phase,
      durationMs: now() - start,
      data: {
        ...eventData(),
        ...(startEvent
          ? { event: 'settled' }
          : { error: error instanceof Error ? error.message : String(error) }),
      },
    });
    throw error;
  }
}

/**
 * Where a flushed diagnostics record landed: a path on THIS host, plus the
 * locator a remote caller can fetch the same record by when the record is a
 * session request record. `ref` is absent for the homedir fallback file below,
 * which no daemon route serves.
 */
export type FlushedDiagnosticsRecord = {
  path: string;
  ref?: DiagnosticsRecordRef;
};

export function flushDiagnosticsToSessionFile(
  options: { force?: boolean } = {},
): FlushedDiagnosticsRecord | null {
  const scope = diagnosticsStorage.getStore();
  if (!scope) return null;
  if (!options.force && !scope.debug && !scope.flushOnSuccess) return null;
  if (scope.events.length === 0) return null;
  const values = sortedScopeSensitiveValues(scope);

  try {
    const logPath = scope.logPath ?? scope.flushedLogPath;
    if (logPath) {
      const pendingEvents = scope.events.slice(scope.liveWrittenEventCount);
      if (pendingEvents.length > 0) {
        // Data payloads are fully redacted once at emit time; this flush pass
        // repeats only the caller-declared literal replacement so literals
        // registered after an emit are still scrubbed. Metadata fields are
        // generated identifiers and internal phase names, deliberately no
        // longer re-normalized here. Replacement output is not length-bounded:
        // a short literal can grow past `[REDACTED]`.
        const lines = pendingEvents.map((entry) => stringifyDiagnosticEvent(entry, values));
        appendDiagnosticLine(scope, logPath, `${lines.join('\n')}\n`);
      }
      const logRecord = scope.logRecord;
      scope.events = [];
      scope.liveWrittenEventCount = 0;
      return { path: logPath, ...(logRecord ? { ref: logRecord } : {}) };
    }

    const sessionDir = sanitizePathPart(scope.session ?? 'default');
    const dayDir = new Date().toISOString().slice(0, 10);
    const baseDir = path.join(os.homedir(), '.agent-device', 'logs', sessionDir, dayDir);
    fs.mkdirSync(baseDir, { recursive: true });
    const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const filePath = path.join(baseDir, `${timestamp}-${scope.diagnosticId}.ndjson`);
    // Same single-value-replacement re-pass as the logPath branch above.
    const lines = scope.events.map((entry) => stringifyDiagnosticEvent(entry, values));
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
    scope.flushedLogPath = filePath;
    scope.events = [];
    return { path: filePath };
  } catch {
    return null;
  }
}

/** Longest-first so an overlapping shorter literal cannot truncate a longer one. */
function sortedScopeSensitiveValues(scope: DiagnosticsScope): readonly string[] {
  scope.sortedSensitiveValues ??= [...scope.sensitiveValues].sort(
    (left, right) => right.length - left.length,
  );
  return scope.sortedSensitiveValues;
}

function redactScopeData(
  scope: DiagnosticsScope,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const values = sortedScopeSensitiveValues(scope);
  try {
    const redacted = redactDiagnosticData(input);
    return replaceSensitiveValues(
      scope.operatorLog ? redacted : fingerprintLeaseIds(redacted),
      values,
    ) as Record<string, unknown>;
  } catch {
    return replaceSensitiveValues({ reason: 'diagnostic-data-unserializable' }, values) as Record<
      string,
      unknown
    >;
  }
}

function redactSensitiveString(value: string, sensitiveValues: readonly string[]): string {
  return sensitiveValues.reduce(
    (output, sensitive) => output.replaceAll(sensitive, '[REDACTED]'),
    value,
  );
}

function replaceSensitiveValues(value: unknown, sensitiveValues: readonly string[]): unknown {
  if (typeof value === 'bigint') value = value.toString();
  if (typeof value === 'string') {
    return redactSensitiveString(value, sensitiveValues);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => replaceSensitiveValues(entry, sensitiveValues));
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      replaceSensitiveValues(entry, sensitiveValues),
    ]),
  );
}

// `leaseId`, `releasedLeaseIds`, `lease_id`; never `releaseId`.
const LEASE_ID_KEY_RE = /(?:^l|L|[_-]l)ease[_-]?[iI]ds?$/;

/**
 * A lease id is the credential for its session and its output, and a request record can reach
 * another reader. Thus diagnostics name a lease by a fingerprint: the first 8 hex digits of the
 * SHA-256 of the id.
 */
function fingerprintLeaseIds(value: unknown, namesLease = false): unknown {
  if (typeof value === 'string') {
    if (!namesLease) return value;
    const digest = crypto.createHash('sha256').update(value.trim().toLowerCase()).digest('hex');
    return digest.slice(0, 8);
  }
  if (Array.isArray(value)) return value.map((entry) => fingerprintLeaseIds(entry, namesLease));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      fingerprintLeaseIds(entry, LEASE_ID_KEY_RE.test(key)),
    ]),
  );
}

function sanitizePathPart(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
}

function appendDiagnosticLine(scope: DiagnosticsScope, logPath: string, line: string): void {
  const dir = path.dirname(logPath);
  if (!scope.ensuredDirectories.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    scope.ensuredDirectories.add(dir);
  }
  fs.appendFileSync(logPath, line, 'utf8');
}
