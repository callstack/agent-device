import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { assertThrowsAppError, mkdtempForTestSync } from '@agent-device/test-kit';
import { readAppLogPage } from '@agent-device/capture-kit/app-log-read';
import { appendAppLogMarker, clearAppLogFiles, getAppLogPathMetadata } from '../app-log.ts';

// Pinned as a literal on purpose — see the note in packages/host-kit/src/internal/verified-file.test.ts.
const NOT_REGULAR_FILE_HINT =
  'agent-device only reads and writes regular files at this path. Remove the symbolic link or special file there and retry.';

test('marker and clear operations keep app-log file ownership in the daemon', () => {
  const root = mkdtempForTestSync('agent-device-app-log-files-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'checkpoint');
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

test('clear expires a cursor taken before it, so it cannot resolve into the next capture', () => {
  const root = mkdtempForTestSync('agent-device-app-log-clear-cursor-');
  const outPath = path.join(root, 'session', 'app.log');
  appendAppLogMarker(outPath, 'first capture');
  const beforeClear = readAppLogPage(outPath).endCursor;

  clearAppLogFiles(outPath);
  appendAppLogMarker(outPath, 'second capture');

  expect(() => readAppLogPage(outPath, { cursor: beforeClear })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'APP_LOG_CURSOR_EXPIRED' }),
    }),
  );
  expect(readAppLogPage(outPath).entries).toMatchObject([
    { kind: 'mark', message: 'second capture' },
  ]);
});

test('marker writes apply AGENT_DEVICE_APP_LOG_REDACT_PATTERNS and fail before writing on invalid patterns', () => {
  const root = mkdtempForTestSync('agent-device-app-log-redact-mark-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'token=secret-123 before checkout', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'token=\\S+',
  });
  expect(readAppLogPage(outPath).entries).toMatchObject([
    { kind: 'mark', message: '[REDACTED] before checkout' },
  ]);

  const invalidPath = path.join(root, 'invalid', 'app.log');
  expect(() =>
    appendAppLogMarker(invalidPath, 'token=secret-123', {
      AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '[unterminated',
    }),
  ).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({
        reason: 'app_log_redact_pattern_invalid',
        patternIndex: 0,
      }),
    }),
  );
  expect(fs.existsSync(invalidPath)).toBe(false);
});

test.each(['metadata', 'mark', 'clear'] as const)(
  'rejects a final app.log symlink before %s touches its target',
  (operation) => {
    const root = mkdtempForTestSync(`agent-device-app-log-${operation}-`);
    const outPath = path.join(root, 'session', 'app.log');
    const outsidePath = path.join(root, 'outside.log');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outsidePath, 'outside');
    fs.symlinkSync(outsidePath, outPath);

    assertThrowsAppError(
      () => {
        if (operation === 'metadata') getAppLogPathMetadata(outPath);
        else if (operation === 'mark') appendAppLogMarker(outPath, 'checkpoint');
        else clearAppLogFiles(outPath);
      },
      { code: 'COMMAND_FAILED', message: /must be a regular file/, hint: NOT_REGULAR_FILE_HINT },
    );
    expect(fs.readFileSync(outsidePath, 'utf8')).toBe('outside');
    expect(fs.lstatSync(outPath).isSymbolicLink()).toBe(true);
  },
);
