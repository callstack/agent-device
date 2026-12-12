import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '../tmp-dir.fixtures.ts';
import {
  APP_LOG_WINDOW_REASONS,
  resetAppLogIdentity,
  rotateAppLogIfNeeded,
} from './app-log-files.ts';
import { readAppLogEndCursor, readAppLogPage } from './app-log-read.ts';
import type { AppError } from '@agent-device/kernel/errors';

const ROTATE_NOW = { maxBytes: 1, maxRotatedFiles: 1 };

function createLog(): string {
  return path.join(mkdtempForTestSync('agent-device-app-log-read-'), 'app.log');
}

function readError(logPath: string, options: Parameters<typeof readAppLogPage>[1] = {}): AppError {
  try {
    readAppLogPage(logPath, options);
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      return error as AppError;
    }
    throw error;
  }
  throw new Error('expected logs read to fail');
}

function texts(page: ReturnType<typeof readAppLogPage>): string[] {
  return page.entries.map((entry) => entry.raw);
}

test('pages complete lines and resumes from the end cursor without repeating one', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'one\ntwo\n\nthree\n');

  const first = readAppLogPage(logPath, { limit: 2 });
  expect(texts(first)).toEqual(['one', 'two']);
  expect(first.nextCursor).toBe(first.endCursor);

  const second = readAppLogPage(logPath, { cursor: first.nextCursor });
  expect(texts(second)).toEqual(['three']);
  expect(second.nextCursor).toBeUndefined();

  fs.appendFileSync(logPath, 'four\n');
  expect(texts(readAppLogPage(logPath, { cursor: second.endCursor }))).toEqual(['four']);
});

test('leaves the line the stream is still writing for a later page', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'done\nhalf');

  const page = readAppLogPage(logPath);
  expect(texts(page)).toEqual(['done']);
  expect(readAppLogEndCursor(logPath)).toBe(page.endCursor);

  fs.appendFileSync(logPath, ' written\n');
  expect(texts(readAppLogPage(logPath, { cursor: page.endCursor }))).toEqual(['half written']);
});

test('a cursor taken before a rotation reads the rest of that file, then the new one', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'one\ntwo\nthree\n');
  const first = readAppLogPage(logPath, { limit: 1 });

  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'four\n');

  const rest = readAppLogPage(logPath, { cursor: first.endCursor });
  expect(texts(rest)).toEqual(['two', 'three', 'four']);
  expect(texts(readAppLogPage(logPath))).toEqual(['one', 'two', 'three', 'four']);

  fs.appendFileSync(logPath, 'five\n');
  expect(texts(readAppLogPage(logPath, { cursor: rest.endCursor }))).toEqual(['five']);
});

test('a cursor at the end of a rotated file resumes in the file that replaces it', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'one\n');
  const end = readAppLogPage(logPath).endCursor;

  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'two\n');

  expect(texts(readAppLogPage(logPath, { cursor: end }))).toEqual(['two']);
});

test('a cursor whose file was rotated out fails with the earliest retained cursor', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'one\n');
  const stale = readAppLogPage(logPath, { limit: 1 }).cursor;

  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'two\n');
  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'three\n');

  const earliest = readAppLogPage(logPath);
  expect(texts(earliest)).toEqual(['two', 'three']);
  const expired = readError(logPath, { cursor: stale });
  expect(expired.code).toBe('COMMAND_FAILED');
  expect(expired.details).toMatchObject({
    reason: APP_LOG_WINDOW_REASONS.cursorExpired.reason,
    cursor: stale,
    earliestCursor: earliest.cursor,
  });
});

test('a cursor from before a clear never resolves into what is written afterwards', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'before\n');
  const beforeClear = readAppLogPage(logPath).endCursor;

  resetAppLogIdentity(logPath);
  fs.writeFileSync(logPath, 'after!\nmore\n');

  expect(readError(logPath, { cursor: beforeClear }).details?.reason).toBe(
    APP_LOG_WINDOW_REASONS.cursorExpired.reason,
  );
  expect(texts(readAppLogPage(logPath))).toEqual(['after!', 'more']);
});

test('an untracked rotated file on disk is ignored without failing reads', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'current\n');
  fs.writeFileSync(`${logPath}.1`, 'unrecorded\n');

  expect(texts(readAppLogPage(logPath))).toEqual(['current']);
  expect(readAppLogEndCursor(logPath)).toMatch(/^[0-9a-f]+-8$/);

  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'next\n');
  expect(texts(readAppLogPage(logPath))).toEqual(['current', 'next']);
});

test('clips a line past the per-line cap and keeps the lines around it whole', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, `before\n${'x'.repeat(200_000)}\nafter\n`);

  const page = readAppLogPage(logPath);
  expect(page.entries.map((entry) => entry.clipped)).toEqual([undefined, true, undefined]);
  expect(texts(page)).toEqual(['before', 'x'.repeat(8 * 1024), 'after']);
});

test('a rotation after a retained file went missing never serves an older file under a stale cursor', () => {
  const logPath = createLog();
  const keepThree = { maxBytes: 1, maxRotatedFiles: 3 };
  const cursors: string[] = [];
  for (const line of ['zero', 'one', 'two']) {
    fs.writeFileSync(logPath, `${line}\n`);
    cursors.push(readAppLogPage(logPath).endCursor.replace(/-\d+$/, '-0'));
    rotateAppLogIfNeeded(logPath, keepThree);
  }
  fs.writeFileSync(logPath, 'three\n');
  fs.unlinkSync(`${logPath}.2`);
  rotateAppLogIfNeeded(logPath, keepThree);
  fs.writeFileSync(logPath, 'four\n');

  const page = readAppLogPage(logPath);
  expect(texts(page)).toEqual(['two', 'three', 'four']);
  // `one` was unlinked; `zero` must not be served in its place.
  expect(readError(logPath, { cursor: cursors[1] }).details).toMatchObject({
    reason: APP_LOG_WINDOW_REASONS.cursorExpired.reason,
    earliestCursor: page.cursor,
  });
});

test('a rotated file left by an earlier configuration is never read as part of the window', () => {
  const logPath = createLog();
  fs.writeFileSync(`${logPath}.2`, 'leftover\n');
  fs.writeFileSync(logPath, 'first\n');
  const firstCursor = readAppLogPage(logPath).cursor;
  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'second\n');
  const secondCursor = readAppLogPage(logPath, { limit: 1 }).nextCursor!;
  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'third\n');

  // Two rotations that keep one file: `first` is gone, and `app.log.2` was never theirs.
  const page = readAppLogPage(logPath);
  expect(texts(page)).toEqual(['second', 'third']);
  expect(page.cursor).not.toBe(firstCursor);
  expect(secondCursor).toBeTruthy();
});

test('caps each page on serialized JSON entry bytes rather than raw input bytes', () => {
  const logPath = createLog();
  // Android log lines duplicate payload into both `raw` and `message`, and quotes expand in JSON.
  const payload = '"'.repeat(4 * 1024);
  const line = `11-30 17:22:12.286 I/AppTag( 1234): ${payload}`;
  fs.writeFileSync(logPath, `${line}\n`.repeat(30));

  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = readAppLogPage(logPath, { cursor, limit: 500 });
    const serializedBytes = Buffer.byteLength(JSON.stringify(page.entries), 'utf8');
    expect(serializedBytes).toBeLessThanOrEqual(256 * 1024);
    expect(page.entries.length).toBeGreaterThan(0);
    seen.push(...texts(page));
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor);

  expect(pages).toBeGreaterThan(1);
  expect(seen).toHaveLength(30);
});

test('bounds raw scan work across blank lines and makes resumable forward progress', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, `${'\n'.repeat(600_000)}after-blanks\n`);

  const first = readAppLogPage(logPath, { limit: 100 });
  expect(first.entries).toEqual([]);
  expect(first.nextCursor).toBeDefined();
  expect(first.nextCursor).not.toBe(first.cursor);

  const second = readAppLogPage(logPath, { cursor: first.nextCursor, limit: 100 });
  expect(texts(second)).toEqual(['after-blanks']);
  expect(second.nextCursor).toBeUndefined();
});

test('bounds raw scan work across an unbroken multi-megabyte line on an active file', () => {
  const logPath = createLog();
  const hugeLine = 'z'.repeat(1_200_000);
  fs.writeFileSync(logPath, hugeLine);

  const first = readAppLogPage(logPath);
  expect(first.entries).toHaveLength(1);
  expect(first.entries[0]?.clipped).toBe(true);
  expect(first.entries[0]?.raw).toBe('z'.repeat(8 * 1024));
  expect(first.nextCursor).toMatch(/^[0-9a-f]+-\d+-s$/);

  let cursor = first.nextCursor;
  let lastEndCursor = first.endCursor;
  let skips = 0;
  while (cursor) {
    const page = readAppLogPage(logPath, { cursor });
    expect(page.entries).toEqual([]);
    expect(page.endCursor).not.toBe(cursor);
    lastEndCursor = page.endCursor;
    cursor = page.nextCursor;
    skips += 1;
  }
  expect(skips).toBeGreaterThanOrEqual(2);
  expect(lastEndCursor).toMatch(/^[0-9a-f]+-1200000-s$/);

  // Polling at EOF does not duplicate the entry; finishing the line resumes at the next line.
  expect(readAppLogPage(logPath, { cursor: lastEndCursor }).entries).toEqual([]);
  fs.appendFileSync(logPath, 'tail\nafter-huge\n');
  const resumed = readAppLogPage(logPath, { cursor: lastEndCursor });
  expect(texts(resumed)).toEqual(['after-huge']);
  expect(resumed.nextCursor).toBeUndefined();
});

test('bounds backwards newline scanning in readAppLogEndCursor', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'x'.repeat(700_000));
  expect(readAppLogEndCursor(logPath)).toBeUndefined();
});

test('rejects a cursor no logs command could have returned', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'one\ntwo\n');
  const fileId = readAppLogPage(logPath).cursor.split('-')[0];
  expect(readError(logPath, { cursor: '12' }).code).toBe('INVALID_ARGS');
  expect(readError(logPath, { cursor: `${fileId}-1` }).code).toBe('INVALID_ARGS');
  expect(readError(logPath, { cursor: `${fileId}-0-s` }).code).toBe('INVALID_ARGS');
  expect(readError(logPath, { limit: 501 }).code).toBe('INVALID_ARGS');
});
