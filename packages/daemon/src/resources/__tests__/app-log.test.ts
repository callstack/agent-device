import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  assertRejectsAppError,
  assertThrowsAppError,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { readAppLogPage } from '@agent-device/capture-kit/app-log-read';
import { appendAppLogMarker, clearAppLogFiles, getAppLogPathMetadata } from '../app-log.ts';

// Pinned as a literal on purpose — see the note in packages/host-kit/src/internal/verified-file.test.ts.
const NOT_REGULAR_FILE_HINT =
  'agent-device only reads and writes regular files at this path. Remove the symbolic link or special file there and retry.';

test('marker and clear operations keep app-log file ownership in the daemon', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-files-');
  const outPath = path.join(root, 'session', 'app.log');

  await appendAppLogMarker(outPath, 'checkpoint', process.env);
  fs.writeFileSync(`${outPath}.1`, 'rotated');

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(/\[agent-device\]\[mark\].* checkpoint/);
  expect(getAppLogPathMetadata(outPath)).toMatchObject({ exists: true });
  expect(clearAppLogFiles(outPath)).toEqual({
    path: outPath,
    cleared: true,
    removedRotatedFiles: 1,
  });
  expect(fs.readFileSync(outPath, 'utf8')).toBe('');
  expect(fs.existsSync(`${outPath}.1`)).toBe(false);
});

test('clear expires a cursor taken before it, so it cannot resolve into the next capture', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-clear-cursor-');
  const outPath = path.join(root, 'session', 'app.log');
  await appendAppLogMarker(outPath, 'first capture', process.env);
  const beforeClear = readAppLogPage(outPath).endCursor;

  clearAppLogFiles(outPath);
  await appendAppLogMarker(outPath, 'second capture', process.env);

  expect(() => readAppLogPage(outPath, { cursor: beforeClear })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'APP_LOG_CURSOR_EXPIRED' }),
    }),
  );
  expect(readAppLogPage(outPath).entries).toMatchObject([
    { kind: 'mark', message: 'second capture' },
  ]);
});

test('mark redacts the marker text with the configured app-log redaction patterns', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-');
  const outPath = path.join(root, 'session', 'app.log');

  await appendAppLogMarker(outPath, 'before token=abc123 after', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`token=\w+`,
  });

  const written = fs.readFileSync(outPath, 'utf8');
  expect(written).toContain('before [REDACTED] after');
  expect(written).not.toContain('abc123');
});

test('mark redacts a multiline marker with a line-anchored pattern', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-multiline-');
  const outPath = path.join(root, 'session', 'app.log');

  await appendAppLogMarker(outPath, 'note\ntoken=abc123', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`^token=\w+`,
  });

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(/\] note\n\[REDACTED\]\n$/);
});

test('mark applies line-anchored patterns to the first line of the marker text', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-first-line-');
  const outPath = path.join(root, 'session', 'app.log');

  await appendAppLogMarker(outPath, 'token=abc123', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`^token=\w+`,
  });

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(
    /^\[agent-device\]\[mark\]\[[^\]]+\] \[REDACTED\]\n$/,
  );
});

test('logs read returns an anchored marker redacted as one mark entry after the cursor', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-read-');
  const outPath = path.join(root, 'session', 'app.log');
  const env = { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`^token=\w+` };
  await appendAppLogMarker(outPath, 'before', env);
  const cursor = readAppLogPage(outPath).endCursor;

  await appendAppLogMarker(outPath, 'token=abc123', env);

  const page = readAppLogPage(outPath, { cursor });
  expect(page.entries).toEqual([expect.objectContaining({ kind: 'mark', message: '[REDACTED]' })]);
  expect(page.entries[0]?.raw).not.toContain('abc123');
  expect(page.nextCursor).toBeUndefined();
  expect(readAppLogPage(outPath, { cursor: page.endCursor }).entries).toEqual([]);
});

test('mark keeps its header and record terminator out of reach of the patterns', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-framing-');
  const outPath = path.join(root, 'session', 'app.log');

  await appendAppLogMarker(outPath, 'agent-device done', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`agent-device,done\n`,
  });

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(
    /^\[agent-device\]\[mark\]\[[^\]]+\] \[REDACTED\] \[REDACTED\]\n$/,
  );
});

test('mark with an invalid redaction pattern leaves the app-log files untouched', async () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-invalid-');
  const outPath = path.join(root, 'session', 'app.log');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'current');
  fs.writeFileSync(`${outPath}.1`, 'rotated');

  await expect(
    appendAppLogMarker(outPath, 'checkpoint', {
      AGENT_DEVICE_APP_LOG_MAX_BYTES: '1',
      AGENT_DEVICE_APP_LOG_MAX_FILES: '1',
      AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(',
    }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

  expect(fs.readFileSync(outPath, 'utf8')).toBe('current');
  expect(fs.readFileSync(`${outPath}.1`, 'utf8')).toBe('rotated');

  const freshPath = path.join(root, 'fresh-session', 'app.log');
  await expect(
    appendAppLogMarker(freshPath, 'checkpoint', {
      AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(',
    }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(fs.existsSync(path.dirname(freshPath))).toBe(false);
});

test.each(['metadata', 'mark', 'clear'] as const)(
  'rejects a final app.log symlink before %s touches its target',
  async (operation) => {
    const root = mkdtempForTestSync(`agent-device-app-log-${operation}-`);
    const outPath = path.join(root, 'session', 'app.log');
    const outsidePath = path.join(root, 'outside.log');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outsidePath, 'outside');
    fs.symlinkSync(outsidePath, outPath);

    const expected = {
      code: 'COMMAND_FAILED',
      message: /must be a regular file/,
      hint: NOT_REGULAR_FILE_HINT,
    };
    if (operation === 'mark') {
      await assertRejectsAppError(
        () => appendAppLogMarker(outPath, 'checkpoint', process.env),
        expected,
      );
    } else {
      assertThrowsAppError(() => {
        if (operation === 'metadata') getAppLogPathMetadata(outPath);
        else clearAppLogFiles(outPath);
      }, expected);
    }
    expect(fs.readFileSync(outsidePath, 'utf8')).toBe('outside');
    expect(fs.lstatSync(outPath).isSymbolicLink()).toBe(true);
  },
);
