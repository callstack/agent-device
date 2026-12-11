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
const READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

export type AppLogPage = Readonly<{
  cursor: string;
  limit: number;
  entries: readonly AppLogEntry[];
  /** Present only when more complete lines follow this page. */
  nextCursor?: string;
  /** The position after the last line this page covered; a tailing reader resumes from it. */
  endCursor: string;
}>;

type ReadAppLogPageOptions = Readonly<{ cursor?: string; limit?: number | string }>;
type ScannedLine = Readonly<{
  bytes: Buffer;
  clipped: boolean;
  endOffset: number;
  terminated: boolean;
}>;

/**
 * One bounded page of complete `app.log` lines after `cursor`, oldest first, across the retained
 * rotated files. A line longer than the per-line cap is cut and its entry flagged `clipped`. The
 * last line of the active file is left for a later page until its newline arrives, since the
 * stream may still be writing it.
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
  const page: { bytes: number; position: AppLogCursor; nextCursor?: AppLogCursor } = {
    bytes: 0,
    position: start,
  };

  for (const file of window.files) {
    if (file.generation < start.generation) continue;
    const isActive = file.generation === window.activeGeneration;
    scanLines(file.path, file.generation === start.generation ? start.offset : 0, (line) => {
      if (!line.terminated && isActive) return false;
      const text = decodeLine(line);
      if (text.trim().length > 0) {
        const full = entries.length >= limit || page.bytes + line.bytes.length > MAX_PAGE_BYTES;
        if (full && entries.length > 0) {
          page.nextCursor = page.position;
          return false;
        }
        entries.push(parseAppLogLine(line.clipped ? { text, clipped: true } : { text }));
        page.bytes += line.bytes.length;
      }
      page.position = { ...start, generation: file.generation, offset: line.endOffset };
      return true;
    });
    if (page.nextCursor) break;
    // A rotated file gains no more lines, so the position moves to the generation after it.
    if (!isActive) page.position = { ...start, generation: file.generation + 1, offset: 0 };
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
 * what a later capture window adds. Undefined when the window cannot be verified or the file cannot
 * be read, so a command that only reports the cursor does not fail on it after doing its work.
 */
export function readAppLogEndCursor(logPath: string): string | undefined {
  try {
    const window = readAppLogWindow(logPath);
    return formatAppLogCursor({
      epoch: window.epoch,
      generation: window.activeGeneration,
      offset: readLastLineEnd(logPath),
    });
  } catch {
    return undefined;
  }
}

/** The offset after the file's last newline, found from the end so a large log is not scanned. */
function readLastLineEnd(filePath: string): number {
  const descriptor = openVerifiedFileForRead(filePath);
  if (descriptor === undefined) return 0;
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let end = fs.fstatSync(descriptor).size;
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const bytesRead = fs.readSync(descriptor, chunk, 0, end - start, start);
      const newline = chunk.subarray(0, bytesRead).lastIndexOf(NEWLINE);
      if (newline !== -1) return start + newline + 1;
      end = start;
    }
    return 0;
  } finally {
    fs.closeSync(descriptor);
  }
}

function placeCursor(cursor: AppLogCursor, window: AppLogWindow): AppLogCursor {
  const expired = () => appLogCursorExpiredError(cursor, window.earliest);
  if (cursor.epoch !== window.epoch) throw expired();
  if (cursor.generation < window.earliest.generation) throw expired();
  if (cursor.generation > window.activeGeneration) throw expired();
  const file = window.files.find((candidate) => candidate.generation === cursor.generation);
  const boundary = file
    ? readCursorBoundary(file.path, cursor.offset)
    : { size: 0, onLineStart: cursor.offset === 0 };
  if (cursor.offset > boundary.size) throw expired();
  if (!boundary.onLineStart) {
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

/**
 * Visit each line of one file from a byte offset. `endOffset` is the offset after the line's
 * newline. Bytes past the per-line cap are counted and dropped, so one unbroken multi-megabyte
 * line costs no more memory than the cap. Return false from `onLine` to stop.
 */
function scanLines(
  filePath: string,
  startOffset: number,
  onLine: (line: ScannedLine) => boolean,
): void {
  const descriptor = openVerifiedFileForRead(filePath);
  if (descriptor === undefined) return;
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let kept: Buffer[] = [];
    let keptBytes = 0;
    let lineBytes = 0;
    let offset = startOffset;
    const keep = (part: Buffer) => {
      lineBytes += part.length;
      const room = MAX_LINE_BYTES - keptBytes;
      if (room <= 0 || part.length === 0) return;
      const copy = Buffer.from(part.subarray(0, room));
      kept.push(copy);
      keptBytes += copy.length;
    };
    const emit = (endOffset: number, terminated: boolean) => {
      const line = {
        bytes: Buffer.concat(kept),
        clipped: lineBytes > keptBytes,
        endOffset,
        terminated,
      };
      kept = [];
      keptBytes = 0;
      lineBytes = 0;
      return onLine(line);
    };
    for (;;) {
      const bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, offset);
      if (bytesRead === 0) break;
      const view = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (
        let newline = view.indexOf(NEWLINE);
        newline !== -1;
        newline = view.indexOf(NEWLINE, lineStart)
      ) {
        keep(view.subarray(lineStart, newline));
        if (!emit(offset + newline + 1, true)) return;
        lineStart = newline + 1;
      }
      keep(view.subarray(lineStart));
      offset += bytesRead;
    }
    if (lineBytes > 0) emit(offset, false);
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
