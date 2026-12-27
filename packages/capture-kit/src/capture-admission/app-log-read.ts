import fs from 'node:fs';
import { AppError, asAppError } from '@agent-device/kernel/errors';
import { openVerifiedFileForRead } from '@agent-device/host-kit/file';
import type { AppLogEntry } from '@agent-device/contracts/observability';
import { parseAppLogLine } from '../app-log-entry.ts';
import {
  appLogCursorExpiredError,
  formatAppLogCursor,
  parseAppLogCursor,
  readAppLogWindow,
  type AppLogCursor,
  type AppLogWindow,
} from './app-log-files.ts';

const DEFAULT_LINE_LIMIT = 100;
const MAX_LINE_LIMIT = 500;
const MAX_LINE_BYTES = 8 * 1024;
const MAX_PAGE_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 512 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

export type AppLogPage = Readonly<{
  cursor: string;
  limit: number;
  entries: readonly AppLogEntry[];
  /** Present only when more log data follows this page. */
  nextCursor?: string;
  /** The position after the last log data this page covered; a tailing reader resumes from it. */
  endCursor: string;
}>;

type ReadAppLogPageOptions = Readonly<{ cursor?: string; limit?: number | string }>;
type ScannedLine = Readonly<{
  bytes: Buffer;
  clipped: boolean;
  endOffset: number;
  terminated: boolean;
}>;
type PageProgress = {
  /** Serialized UTF-8 byte length of the `entries` JSON array, starting at 2 for `[]`. */
  bytes: number;
  position: AppLogCursor;
  nextCursor?: AppLogCursor;
};
type ScanBudget = { remaining: number };

/**
 * One bounded page of `app.log` lines after `cursor`, oldest first, across the retained rotated
 * files. Response size is capped on serialized JSON entry bytes and file reading is capped on raw
 * scanned bytes, returning a resumable `nextCursor` when either budget stops a page early. A line
 * longer than the per-line cap is cut and its entry flagged `clipped`. Short trailing lines on the
 * active file are left for a later page until their newline arrives, since the stream may still be
 * writing them.
 */
export function readAppLogPage(logPath: string, options: ReadAppLogPageOptions = {}): AppLogPage {
  try {
    return readPage(logPath, options);
  } catch (error) {
    // A file that cannot be opened or read fails as a command, not as an unknown error.
    throw asAppError(error, 'COMMAND_FAILED');
  }
}

function readPage(logPath: string, options: ReadAppLogPageOptions): AppLogPage {
  const limit = normalizeLimit(options.limit);
  const window = readAppLogWindow(logPath);
  const start = options.cursor?.trim()
    ? placeCursor(parseAppLogCursor(options.cursor), window)
    : window.earliest;

  const entries: AppLogEntry[] = [];
  const page: PageProgress = { bytes: 2, position: start };
  const budget: ScanBudget = { remaining: MAX_SCAN_BYTES };
  const startFileIndex = window.files.findIndex((file) => file.fileId === start.fileId);

  const context: PageScanContext = {
    start,
    limit,
    entries,
    page,
    budget,
  };

  for (let index = startFileIndex; index >= 0 && index < window.files.length; index += 1) {
    const file = window.files[index];
    if (!file) continue;
    const isActive = file.fileId === window.activeFileId;
    const fileStart =
      file.fileId === start.fileId
        ? { offset: start.offset, skipLineTail: Boolean(start.skipLineTail) }
        : { offset: 0, skipLineTail: false };

    const outcome = scanFile(file, fileStart, isActive, context);
    if (outcome === 'stopped') break;

    // A rotated file gains no more lines, so the position moves to the next file.
    if (!isActive) {
      const nextFileId = window.files[index + 1]?.fileId ?? window.activeFileId;
      page.position = { fileId: nextFileId, offset: 0 };
    }
  }

  return {
    cursor: formatAppLogCursor(start),
    limit,
    entries,
    ...(page.nextCursor ? { nextCursor: formatAppLogCursor(page.nextCursor) } : {}),
    endCursor: formatAppLogCursor(page.position),
  };
}

/**
 * The position after the last complete line written so far, for a caller that wants to read only
 * what a later capture window adds. Undefined when the file cannot be read or no newline falls
 * within the backwards scan cap, so a command that only reports the cursor does not fail on it.
 */
export function readAppLogEndCursor(logPath: string): string | undefined {
  try {
    const window = readAppLogWindow(logPath);
    const offset = readLastLineEnd(logPath);
    if (offset === undefined) return undefined;
    return formatAppLogCursor({ fileId: window.activeFileId, offset });
  } catch {
    return undefined;
  }
}

/**
 * The offset after the file's last newline within the backwards scan cap, or undefined when the
 * tail contains no newline within that cap.
 */
function readLastLineEnd(filePath: string): number | undefined {
  const descriptor = openVerifiedFileForRead(filePath);
  if (descriptor === undefined) return 0;
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const size = fs.fstatSync(descriptor).size;
    if (size === 0) return 0;
    const floor = Math.max(0, size - MAX_SCAN_BYTES);
    let end = size;
    while (end > floor) {
      const start = Math.max(floor, end - chunk.length);
      const bytesRead = fs.readSync(descriptor, chunk, 0, end - start, start);
      if (bytesRead === 0) break;
      const newline = chunk.subarray(0, bytesRead).lastIndexOf(NEWLINE);
      if (newline !== -1) return start + newline + 1;
      end = start;
    }
    return floor === 0 ? 0 : undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

function placeCursor(cursor: AppLogCursor, window: AppLogWindow): AppLogCursor {
  const expired = () => appLogCursorExpiredError(cursor, window.earliest);
  const file = window.files.find((candidate) => candidate.fileId === cursor.fileId);
  if (!file && cursor.fileId !== window.activeFileId) throw expired();
  const boundary = file
    ? readCursorBoundary(file.path, cursor.offset)
    : { size: 0, onLineStart: cursor.offset === 0 };
  if (cursor.offset > boundary.size) throw expired();
  const validPosition = cursor.skipLineTail ? !boundary.onLineStart : boundary.onLineStart;
  if (!validPosition) {
    throw new AppError(
      'INVALID_ARGS',
      'logs read cursor must be a cursor that a logs command returned.',
    );
  }
  return cursor;
}

function readCursorBoundary(
  filePath: string,
  offset: number,
): { size: number; onLineStart: boolean } {
  const descriptor = openVerifiedFileForRead(filePath);
  if (descriptor === undefined) return { size: 0, onLineStart: offset === 0 };
  try {
    const size = fs.fstatSync(descriptor).size;
    if (offset === 0 || offset > size) return { size, onLineStart: offset === 0 };
    const previous = Buffer.allocUnsafe(1);
    const bytesRead = fs.readSync(descriptor, previous, 0, 1, offset - 1);
    return { size, onLineStart: bytesRead === 1 && previous[0] === NEWLINE };
  } finally {
    fs.closeSync(descriptor);
  }
}

type PageScanContext = Readonly<{
  start: AppLogCursor;
  limit: number;
  entries: AppLogEntry[];
  page: PageProgress;
  budget: ScanBudget;
}>;

type FileScanState = {
  offset: number;
  skippingTail: boolean;
  kept: Buffer[];
  keptBytes: number;
  lineBytes: number;
};

function appendEntryOrStop(line: ScannedLine, context: PageScanContext): boolean {
  const text = decodeLine(line);
  if (text.trim().length === 0) return true;
  const entry = parseAppLogLine(line.clipped ? { text, clipped: true } : { text });
  const entryBytes =
    Buffer.byteLength(JSON.stringify(entry), 'utf8') + (context.entries.length > 0 ? 1 : 0);
  const full =
    context.entries.length >= context.limit || context.page.bytes + entryBytes > MAX_PAGE_BYTES;
  if (full && context.entries.length > 0) {
    context.page.nextCursor = context.page.position;
    return false;
  }
  context.entries.push(entry);
  context.page.bytes += entryBytes;
  return true;
}

function hasSamePosition(a: AppLogCursor, b: AppLogCursor): boolean {
  return (
    a.fileId === b.fileId &&
    a.offset === b.offset &&
    Boolean(a.skipLineTail) === Boolean(b.skipLineTail)
  );
}

function keepLinePart(state: FileScanState, part: Buffer): void {
  state.lineBytes += part.length;
  const room = MAX_LINE_BYTES - state.keptBytes;
  if (room <= 0 || part.length === 0) return;
  const copy = Buffer.from(part.subarray(0, room));
  state.kept.push(copy);
  state.keptBytes += copy.length;
}

function takeScannedLine(
  state: FileScanState,
  endOffset: number,
  terminated: boolean,
): ScannedLine {
  const line = {
    bytes: Buffer.concat(state.kept),
    clipped: state.lineBytes > state.keptBytes,
    endOffset,
    terminated,
  };
  state.kept = [];
  state.keptBytes = 0;
  state.lineBytes = 0;
  return line;
}

function consumeChunk(
  fileId: string,
  view: Buffer,
  state: FileScanState,
  context: PageScanContext,
): boolean {
  let pos = 0;
  if (state.skippingTail) {
    const newline = view.indexOf(NEWLINE);
    if (newline === -1) {
      state.offset += view.length;
      context.page.position = { fileId, offset: state.offset, skipLineTail: true };
      return true;
    }
    pos = newline + 1;
    state.skippingTail = false;
    context.page.position = { fileId, offset: state.offset + pos };
  }

  for (
    let newline = view.indexOf(NEWLINE, pos);
    newline !== -1;
    newline = view.indexOf(NEWLINE, pos)
  ) {
    keepLinePart(state, view.subarray(pos, newline));
    const endOffset = state.offset + newline + 1;
    if (!appendEntryOrStop(takeScannedLine(state, endOffset, true), context)) {
      return false;
    }
    context.page.position = { fileId, offset: endOffset };
    pos = newline + 1;
  }

  keepLinePart(state, view.subarray(pos));
  state.offset += view.length;
  return true;
}

function settleFileScan(
  fileId: string,
  fileSize: number,
  isActive: boolean,
  state: FileScanState,
  context: PageScanContext,
): 'completed' | 'stopped' {
  if (state.skippingTail) {
    if (state.offset < fileSize) {
      context.page.nextCursor = context.page.position;
      return 'stopped';
    }
    return 'completed';
  }

  if (state.offset < fileSize) {
    const stalledOnSingleLine =
      state.lineBytes > 0 &&
      hasSamePosition(context.page.position, context.start) &&
      context.entries.length === 0;
    if (stalledOnSingleLine) {
      // One unbroken line consumed the whole scan budget; its MAX_LINE_BYTES prefix is already
      // immutable on disk, so emit the clipped entry once and skip the rest of the line tail.
      appendEntryOrStop(takeScannedLine(state, state.offset, false), context);
      context.page.position = { fileId, offset: state.offset, skipLineTail: true };
    }
    context.page.nextCursor = context.page.position;
    return 'stopped';
  }

  if (state.lineBytes === 0) return 'completed';
  if (!isActive) {
    if (!appendEntryOrStop(takeScannedLine(state, state.offset, false), context)) {
      return 'stopped';
    }
    context.page.position = { fileId, offset: state.offset };
    return 'completed';
  }
  if (state.lineBytes >= MAX_SCAN_BYTES) {
    // Active file ended with an unterminated line at least MAX_SCAN_BYTES long; emit its
    // clipped prefix now so subsequent polls resume at EOF without re-scanning it.
    appendEntryOrStop(takeScannedLine(state, state.offset, false), context);
    context.page.position = { fileId, offset: state.offset, skipLineTail: true };
  }
  return 'completed';
}

/**
 * Scan one retained file within the shared raw-byte budget. Bytes past `MAX_LINE_BYTES` are counted
 * and dropped, so one unbroken multi-megabyte line costs no more memory than the cap.
 */
function scanFile(
  file: Readonly<{ fileId: string; path: string }>,
  fileStart: Readonly<{ offset: number; skipLineTail: boolean }>,
  isActive: boolean,
  context: PageScanContext,
): 'completed' | 'stopped' {
  const descriptor = openVerifiedFileForRead(file.path);
  if (descriptor === undefined) return 'completed';
  try {
    const fileSize = fs.fstatSync(descriptor).size;
    if (fileStart.offset >= fileSize) return 'completed';
    if (context.budget.remaining <= 0) {
      context.page.nextCursor = context.page.position;
      return 'stopped';
    }

    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const state: FileScanState = {
      offset: fileStart.offset,
      skippingTail: fileStart.skipLineTail,
      kept: [],
      keptBytes: 0,
      lineBytes: 0,
    };

    while (state.offset < fileSize && context.budget.remaining > 0) {
      const toRead = Math.min(chunk.length, context.budget.remaining, fileSize - state.offset);
      const bytesRead = fs.readSync(descriptor, chunk, 0, toRead, state.offset);
      if (bytesRead === 0) break;
      context.budget.remaining -= bytesRead;
      if (!consumeChunk(file.fileId, chunk.subarray(0, bytesRead), state, context)) {
        return 'stopped';
      }
    }

    return settleFileScan(file.fileId, fileSize, isActive, state, context);
  } finally {
    fs.closeSync(descriptor);
  }
}

function decodeLine(line: ScannedLine): string {
  const text = line.bytes.toString('utf8');
  // A clip can cut a multi-byte character, which decodes to a replacement character.
  const whole = line.clipped ? text.replace(/�+$/, '') : text;
  return whole.endsWith('\r') ? whole.slice(0, -1) : whole;
}

function normalizeLimit(value: number | string | undefined): number {
  if (value === undefined) return DEFAULT_LINE_LIMIT;
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_LINE_LIMIT;
  const limit = typeof value === 'string' ? Number(value) : value;
  if (Number.isInteger(limit) && limit >= 1 && limit <= MAX_LINE_LIMIT) return limit;
  throw new AppError('INVALID_ARGS', `logs read limit must be between 1 and ${MAX_LINE_LIMIT}.`);
}
