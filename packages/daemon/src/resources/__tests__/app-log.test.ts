import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { assertThrowsAppError, mkdtempForTestSync } from '@agent-device/test-kit';
import { appendAppLogMarker, clearAppLogFiles, getAppLogPathMetadata } from '../app-log.ts';

// Pinned as a literal on purpose — see the note in packages/host-kit/src/internal/verified-file.test.ts.
const NOT_REGULAR_FILE_HINT =
  'agent-device only reads and writes regular files at this path. Remove the symbolic link or special file there and retry.';

test('marker and clear operations keep app-log file ownership in the daemon', () => {
  const root = mkdtempForTestSync('agent-device-app-log-files-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'checkpoint', process.env);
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

test('mark redacts the marker text with the configured app-log redaction patterns', () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'before token=abc123 after', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`token=\w+`,
  });

  const written = fs.readFileSync(outPath, 'utf8');
  expect(written).toContain('before [REDACTED] after');
  expect(written).not.toContain('abc123');
});

test('mark redacts a multiline marker with a line-anchored pattern', () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-multiline-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'note\ntoken=abc123', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`^token=\w+`,
  });

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(/\] note\n\[REDACTED\]\n$/);
});

test('mark applies line-anchored patterns to the first line of the marker text', () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-first-line-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'token=abc123', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`^token=\w+`,
  });

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(
    /^\[agent-device\]\[mark\]\[[^\]]+\] \[REDACTED\]\n$/,
  );
});

test('mark keeps its header and record terminator out of reach of the patterns', () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-framing-');
  const outPath = path.join(root, 'session', 'app.log');

  appendAppLogMarker(outPath, 'agent-device done', {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`agent-device,done\n`,
  });

  expect(fs.readFileSync(outPath, 'utf8')).toMatch(
    /^\[agent-device\]\[mark\]\[[^\]]+\] \[REDACTED\] \[REDACTED\]\n$/,
  );
});

test('mark with an invalid redaction pattern leaves the app-log files untouched', () => {
  const root = mkdtempForTestSync('agent-device-app-log-mark-redact-invalid-');
  const outPath = path.join(root, 'session', 'app.log');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'current');
  fs.writeFileSync(`${outPath}.1`, 'rotated');

  assertThrowsAppError(
    () =>
      appendAppLogMarker(outPath, 'checkpoint', {
        AGENT_DEVICE_APP_LOG_MAX_BYTES: '1',
        AGENT_DEVICE_APP_LOG_MAX_FILES: '1',
        AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(',
      }),
    { code: 'INVALID_ARGS' },
  );

  expect(fs.readFileSync(outPath, 'utf8')).toBe('current');
  expect(fs.readFileSync(`${outPath}.1`, 'utf8')).toBe('rotated');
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

    // `mark` runs through ensureAppLogPath's own symlink guard ("must not be a symbolic
    // link"); `metadata` and `clear` go straight to the shared verified-file open path,
    // whose identity check reports the path as simply not a regular file.
    const expectedMessage =
      operation === 'mark' ? /must not be a symbolic link/ : /must be a regular file/;
    assertThrowsAppError(
      () => {
        if (operation === 'metadata') getAppLogPathMetadata(outPath);
        else if (operation === 'mark') appendAppLogMarker(outPath, 'checkpoint', process.env);
        else clearAppLogFiles(outPath);
      },
      { code: 'COMMAND_FAILED', message: expectedMessage, hint: NOT_REGULAR_FILE_HINT },
    );
    expect(fs.readFileSync(outsidePath, 'utf8')).toBe('outside');
    expect(fs.lstatSync(outPath).isSymbolicLink()).toBe(true);
  },
);
