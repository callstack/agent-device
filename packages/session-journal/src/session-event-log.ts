import type { SessionAction } from '@agent-device/contracts/session';
import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { redactDiagnosticData } from '@agent-device/kernel/redaction';
import { emitDiagnostic, getDiagnosticsMeta } from '@agent-device/host-kit/diagnostics';
import { isRecord } from '@agent-device/kernel/record';
import type { DaemonRequest, DaemonResponse } from '@agent-device/kernel/contracts';
import { buildActionDetails, buildActionSummary } from './session-event-action.ts';
import {
  buildRequestSuccessEventPresentation,
  prepareRequestNoteForStorage,
  readSessionEventString,
} from './session-event-request.ts';
import { scanEventLogLines } from './session-event-log-lines.ts';
import {
  assertSessionEventLogCursorRetained,
  readSessionEventLogWindow,
  resolveSessionEventLogMaxBytes,
  rotateSessionEventLogIfNeeded,
} from './session-event-log-window.ts';

const SESSION_EVENT_LOG_FILENAME = 'events.ndjson';
const EVENT_LOG_VERSION = 1;
const DEFAULT_EVENT_LIMIT = 100;
const MAX_EVENT_LIMIT = 500;
const MAX_QUEUED_ENTRIES = 128;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
type EventLogQueue = { pending: Promise<void>; entries: number; bytes: number };
const pendingEventLogWrites = new Map<string, EventLogQueue>();

export type SessionEventLogEntry = {
  version: 1;
  ts: string;
  session: string;
  kind: 'request.started' | 'request.finished' | 'action.recorded';
  requestId?: string;
  command?: string;
  status?: 'ok' | 'error';
  summary?: string;
  details?: Record<string, unknown>;
};

export type SessionEventLogPage = {
  path: string;
  cursor: string;
  limit: number;
  events: SessionEventLogEntry[];
  /** Present only when more lines follow this page. */
  nextCursor?: string;
  /**
   * The absolute index after the last line this page covered. A tailing reader resumes from it:
   * it counts lines that did not parse as events, which `cursor + events.length` does not.
   */
  endCursor: string;
};

export type SessionEventLogInput = Omit<SessionEventLogEntry, 'version' | 'ts' | 'session'> & {
  ts?: string;
  /**
   * The client-written note of a request event. The writer redacts its first 1,200 code points,
   * bounds the result to 300 code points, and records it as `details.note`. A note cut by either
   * bound ends with `…` within the 300.
   */
  note?: string;
};

type ReadSessionEventLogOptions = { cursor?: string; limit?: number | string };
type RawSessionEventLogEntry = Record<string, unknown> &
  Pick<SessionEventLogEntry, 'version' | 'ts' | 'session' | 'kind'>;

export function resolveSessionEventLogPath(sessionDir: string): string {
  return path.join(sessionDir, SESSION_EVENT_LOG_FILENAME);
}

export function shouldRecordEventForRequest(req: Pick<DaemonRequest, 'command'>): boolean {
  return req.command !== PUBLIC_COMMANDS.events;
}

export function appendSessionEvent(
  eventLogPath: string,
  sessionName: string,
  event: SessionEventLogInput,
  /** The runtime host's environment: the source of the active-file rotation cap. */
  env: NodeJS.ProcessEnv,
): void {
  const { note, ...input } = event;
  const entry = redactDiagnosticData({
    version: EVENT_LOG_VERSION,
    ts: event.ts ?? new Date().toISOString(),
    session: sessionName,
    ...input,
  } satisfies SessionEventLogEntry);
  queueEventLogWrite(eventLogPath, `${JSON.stringify(withNote(entry, note))}\n`, env);
}

/**
 * Adds the finished note to `details` after the entry-wide redaction, so that redaction's
 * 400-code-unit string cap cannot cut the note again.
 */
function withNote(entry: SessionEventLogEntry, note: string | undefined): SessionEventLogEntry {
  if (note === undefined) return entry;
  const storedNote = prepareRequestNoteForStorage(note);
  return storedNote ? { ...entry, details: { ...entry.details, note: storedNote } } : entry;
}

export async function flushSessionEventLogWrites(eventLogPath?: string): Promise<void> {
  const pending = eventLogPath
    ? pendingEventLogWrites.get(eventLogPath)?.pending
    : Promise.all([...pendingEventLogWrites.values()].map((queue) => queue.pending));
  await pending;
}

type EventLogFailureReason =
  | 'entry-too-large'
  | 'queue-full'
  | 'maintenance-failed'
  | 'append-failed';

function reportEventLogFailure(
  eventLogPath: string,
  reason: EventLogFailureReason,
  operation: string,
  error?: unknown,
): void {
  emitDiagnostic({
    level: 'warn',
    phase: 'session_event_log_write_failed',
    data: {
      path: eventLogPath,
      reason,
      operation,
      errno:
        error instanceof AppError ? undefined : (error as NodeJS.ErrnoException | undefined)?.code,
      error: error === undefined ? undefined : normalizeError(error),
    },
  });
}

async function prepareEventLogAppend(
  eventLogPath: string,
  maxBytes: number,
  lineBytes: number,
): Promise<boolean> {
  try {
    await rotateSessionEventLogIfNeeded(eventLogPath, maxBytes, lineBytes);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      reportEventLogFailure(eventLogPath, 'maintenance-failed', 'rotation', error);
      return false;
    }
    try {
      const parent = await fs.promises.stat(path.dirname(eventLogPath));
      if (parent.isDirectory()) {
        reportEventLogFailure(eventLogPath, 'maintenance-failed', 'rotation', error);
        return false;
      }
    } catch (parentError) {
      const parentCode = (parentError as NodeJS.ErrnoException).code;
      if (parentCode !== 'ENOENT' && parentCode !== 'ENOTDIR') {
        reportEventLogFailure(eventLogPath, 'maintenance-failed', 'rotation', error);
        return false;
      }
    }
  }
  try {
    await fs.promises.mkdir(path.dirname(eventLogPath), { recursive: true });
  } catch (mkdirError) {
    reportEventLogFailure(eventLogPath, 'maintenance-failed', 'mkdir', mkdirError);
    return false;
  }
  try {
    await rotateSessionEventLogIfNeeded(eventLogPath, maxBytes, lineBytes);
  } catch (retryError) {
    reportEventLogFailure(eventLogPath, 'maintenance-failed', 'rotation', retryError);
    return false;
  }
  return true;
}

function queueEventLogWrite(eventLogPath: string, line: string, env: NodeJS.ProcessEnv): void {
  const maxBytes = resolveSessionEventLogMaxBytes(env);
  const lineBytes = Buffer.byteLength(line, 'utf8');
  if (lineBytes > Math.min(maxBytes, MAX_QUEUED_BYTES)) {
    reportEventLogFailure(eventLogPath, 'entry-too-large', 'admission');
    return;
  }
  let queue = pendingEventLogWrites.get(eventLogPath);
  if (
    queue &&
    (queue.entries >= MAX_QUEUED_ENTRIES || queue.bytes + lineBytes > MAX_QUEUED_BYTES)
  ) {
    reportEventLogFailure(eventLogPath, 'queue-full', 'admission');
    return;
  }
  if (!queue) {
    queue = { pending: Promise.resolve(), entries: 0, bytes: 0 };
    pendingEventLogWrites.set(eventLogPath, queue);
  }
  const current = queue;
  current.entries += 1;
  current.bytes += lineBytes;
  current.pending = current.pending
    .then(async () => {
      if (!(await prepareEventLogAppend(eventLogPath, maxBytes, lineBytes))) return;
      try {
        await fs.promises.appendFile(eventLogPath, line, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          reportEventLogFailure(eventLogPath, 'append-failed', 'append', error);
          return;
        }
        try {
          await fs.promises.mkdir(path.dirname(eventLogPath), { recursive: true });
        } catch (mkdirError) {
          reportEventLogFailure(eventLogPath, 'maintenance-failed', 'mkdir', mkdirError);
          return;
        }
        try {
          await fs.promises.appendFile(eventLogPath, line, 'utf8');
        } catch (retryError) {
          reportEventLogFailure(eventLogPath, 'append-failed', 'append', retryError);
        }
      }
    })
    .finally(() => {
      current.entries -= 1;
      current.bytes -= lineBytes;
      if (current.entries === 0) pendingEventLogWrites.delete(eventLogPath);
    });
}

export function appendActionEvent(
  eventLogPath: string,
  sessionName: string,
  action: SessionAction,
  env: NodeJS.ProcessEnv,
): void {
  appendSessionEvent(
    eventLogPath,
    sessionName,
    {
      kind: 'action.recorded',
      requestId: getDiagnosticsMeta().requestId,
      command: action.command,
      summary: buildActionSummary(action),
      details: buildActionDetails(action),
    },
    env,
  );
}

export function buildRequestStartedEvent(params: { req: DaemonRequest }): SessionEventLogInput {
  const { req } = params;
  const note = readSessionEventString(req.meta?.note);
  return {
    kind: 'request.started',
    requestId: req.meta?.requestId ?? getDiagnosticsMeta().requestId,
    command: req.command,
    summary: `Started ${req.command}`,
    ...(note ? { note } : {}),
  };
}

export function buildRequestFinishedEvent(params: {
  req: DaemonRequest;
  response: DaemonResponse;
  durationMs: number;
}): SessionEventLogInput {
  const { req, response, durationMs } = params;
  const note = readSessionEventString(req.meta?.note);
  if (response.ok) {
    const presentation = buildRequestSuccessEventPresentation(req, response.data);
    return {
      kind: 'request.finished',
      requestId: req.meta?.requestId ?? getDiagnosticsMeta().requestId,
      command: req.command,
      status: 'ok',
      summary: presentation.summary ?? `Finished ${req.command}`,
      details: { durationMs, ...presentation.details },
      ...(note ? { note } : {}),
    };
  }
  return {
    kind: 'request.finished',
    requestId: req.meta?.requestId ?? getDiagnosticsMeta().requestId,
    command: req.command,
    status: 'error',
    summary: `Failed ${req.command}: ${response.error.code}`,
    details: {
      durationMs,
      code: response.error.code,
      diagnosticId: response.error.diagnosticId,
    },
    ...(note ? { note } : {}),
  };
}

export function readSessionEventLog(
  eventLogPath: string,
  options: ReadSessionEventLogOptions = {},
): SessionEventLogPage {
  const cursor = normalizeCursor(options.cursor);
  const limit = normalizeLimit(options.limit);
  const window = readSessionEventLogWindow(eventLogPath);
  assertSessionEventLogCursorRetained(cursor, window.earliestCursor);
  const page = readSessionEventLogLines(window.files, cursor, limit);
  const events = page.lines.flatMap((line) => {
    const parsed = parseSessionEventLogLine(line);
    return parsed ? [parsed] : [];
  });
  return {
    path: eventLogPath,
    cursor: String(cursor),
    limit,
    events,
    ...(page.nextCursor !== undefined ? { nextCursor: String(page.nextCursor) } : {}),
    endCursor: String(page.endCursor),
  };
}

/**
 * Scan the retained files oldest-first, each starting at the absolute index the
 * verified window assigned it, so a cursor names the same event before and
 * after a rotation.
 */
function readSessionEventLogLines(
  files: readonly { path: string; firstLineIndex: number }[],
  cursor: number,
  limit: number,
): { lines: string[]; nextCursor?: number; endCursor: number } {
  const lines: string[] = [];
  let nextCursor: number | undefined;
  let lineCount = 0;
  for (const file of files) {
    let lineIndex = file.firstLineIndex;
    scanEventLogLines(file.path, (line) => {
      if (lineIndex >= cursor + limit) {
        nextCursor = cursor + limit;
        return false;
      }
      if (lineIndex >= cursor) lines.push(line);
      lineIndex += 1;
    });
    lineCount = lineIndex;
    if (nextCursor !== undefined) break;
  }
  // A cursor past the end stays where the reader asked to resume; it never moves backward.
  const endCursor = Math.max(cursor, Math.min(cursor + limit, lineCount));
  return { lines, ...(nextCursor !== undefined ? { nextCursor } : {}), endCursor };
}

function normalizeCursor(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 0;
  const cursor = Number(value);
  if (Number.isInteger(cursor) && cursor >= 0) return cursor;
  throw new AppError('INVALID_ARGS', 'events cursor must be a non-negative integer string.');
}

function normalizeLimit(value: number | string | undefined): number {
  if (value === undefined) return DEFAULT_EVENT_LIMIT;
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_EVENT_LIMIT;
  const limit = typeof value === 'string' ? Number(value) : value;
  if (Number.isInteger(limit) && limit >= 1 && limit <= MAX_EVENT_LIMIT) return limit;
  throw new AppError('INVALID_ARGS', `events limit must be between 1 and ${MAX_EVENT_LIMIT}.`);
}

function parseSessionEventLogLine(line: string): SessionEventLogEntry | undefined {
  try {
    const parsed = readRawSessionEventLogEntry(JSON.parse(line));
    return parsed ? buildSessionEventLogEntry(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function readRawSessionEventLogEntry(value: unknown): RawSessionEventLogEntry | undefined {
  if (!isRecord(value)) return undefined;
  if (value.version !== EVENT_LOG_VERSION) return undefined;
  if (typeof value.ts !== 'string' || typeof value.session !== 'string') return undefined;
  if (!isSessionEventKind(value.kind)) return undefined;
  return value as RawSessionEventLogEntry;
}

function buildSessionEventLogEntry(parsed: RawSessionEventLogEntry): SessionEventLogEntry {
  const details = isRecord(parsed.details) ? parsed.details : undefined;
  return {
    version: EVENT_LOG_VERSION,
    ts: parsed.ts,
    session: parsed.session,
    kind: parsed.kind,
    ...(typeof parsed.requestId === 'string' ? { requestId: parsed.requestId } : {}),
    ...(typeof parsed.command === 'string' ? { command: parsed.command } : {}),
    ...(isSessionEventStatus(parsed.status) ? { status: parsed.status } : {}),
    ...(typeof parsed.summary === 'string' ? { summary: parsed.summary } : {}),
    ...(details ? { details } : {}),
  };
}

function isSessionEventKind(value: unknown): value is SessionEventLogEntry['kind'] {
  return value === 'request.started' || value === 'request.finished' || value === 'action.recorded';
}

function isSessionEventStatus(
  value: unknown,
): value is NonNullable<SessionEventLogEntry['status']> {
  return value === 'ok' || value === 'error';
}
