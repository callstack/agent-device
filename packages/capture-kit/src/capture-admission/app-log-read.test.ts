import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '../tmp-dir.fixtures.ts';
import {
  APP_LOG_WINDOW_REASONS,
  rotateAppLogIfNeeded,
  startAppLogWindowEpoch,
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

  startAppLogWindowEpoch(logPath);
  fs.writeFileSync(logPath, 'after!\nmore\n');

  expect(readError(logPath, { cursor: beforeClear }).details?.reason).toBe(
    APP_LOG_WINDOW_REASONS.cursorExpired.reason,
  );
  expect(texts(readAppLogPage(logPath))).toEqual(['after!', 'more']);
});

test('a rotated file the window record does not name is refused until the next rotation', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'current\n');
  fs.writeFileSync(`${logPath}.1`, 'unrecorded\n');

  expect(readError(logPath).details?.reason).toBe(APP_LOG_WINDOW_REASONS.windowUnverified.reason);
  expect(readAppLogEndCursor(logPath)).toBeUndefined();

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

test('a rotation after a retained file went missing leaves no file under the wrong generation', () => {
  const logPath = createLog();
  const keepThree = { maxBytes: 1, maxRotatedFiles: 3 };
  for (const line of ['zero', 'one', 'two']) {
    fs.writeFileSync(logPath, `${line}\n`);
    rotateAppLogIfNeeded(logPath, keepThree);
  }
  fs.writeFileSync(logPath, 'three\n');
  fs.unlinkSync(`${logPath}.2`);
  rotateAppLogIfNeeded(logPath, keepThree);
  fs.writeFileSync(logPath, 'four\n');

  expect(texts(readAppLogPage(logPath))).toEqual(['two', 'three', 'four']);
  // Generation 1 held `one`; `zero` must not be served in its place.
  expect(readError(logPath, { cursor: '0-1-0' }).details).toMatchObject({
    reason: APP_LOG_WINDOW_REASONS.cursorExpired.reason,
    earliestCursor: '0-2-0',
  });
});

test('a rotated file left by an earlier configuration is never read as part of the window', () => {
  const logPath = createLog();
  fs.writeFileSync(`${logPath}.2`, 'leftover\n');
  fs.writeFileSync(logPath, 'first\n');
  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'second\n');
  rotateAppLogIfNeeded(logPath, ROTATE_NOW);
  fs.writeFileSync(logPath, 'third\n');

  // Two rotations that keep one file: `first` is gone, and `app.log.2` was never theirs.
  const page = readAppLogPage(logPath);
  expect(texts(page)).toEqual(['second', 'third']);
  expect(page.cursor).toBe('0-1-0');
});

test('ends a page at the byte cap and continues from its next cursor', () => {
  const logPath = createLog();
  const line = 'y'.repeat(8 * 1024);
  fs.writeFileSync(logPath, `${line}\n`.repeat(40));

  const first = readAppLogPage(logPath, { limit: 500 });
  expect(first.entries).toHaveLength(32);
  const second = readAppLogPage(logPath, { cursor: first.nextCursor, limit: 500 });
  expect(second.entries).toHaveLength(8);
  expect(second.nextCursor).toBeUndefined();
});

test('rejects a cursor no logs command could have returned', () => {
  const logPath = createLog();
  fs.writeFileSync(logPath, 'one\ntwo\n');
  expect(readError(logPath, { cursor: '12' }).code).toBe('INVALID_ARGS');
  expect(readError(logPath, { cursor: '0-0-1' }).code).toBe('INVALID_ARGS');
  expect(readError(logPath, { limit: 501 }).code).toBe('INVALID_ARGS');
});
