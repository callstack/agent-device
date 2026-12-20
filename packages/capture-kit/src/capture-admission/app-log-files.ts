import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { lstatIfPresent, NOT_REGULAR_FILE_HINT } from '@agent-device/host-kit/file';

const DEFAULT_MAX_APP_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 1;

export type AppLogRotationConfig = Readonly<{
  maxBytes: number;
  maxRotatedFiles: number;
}>;

/** File policy a runtime output sink applies before it opens `app.log`. */
export function ensureAppLogPath(outPath: string, env: NodeJS.ProcessEnv): void {
  const directory = path.dirname(outPath);
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
  assertAppLogFileIsNotSymbolicLink(outPath);
  rotateAppLogIfNeeded(outPath, resolveAppLogRotationConfig(env));
}

/** The size cap and rotated-file count `app.log` writers apply. */
export function resolveAppLogRotationConfig(env: NodeJS.ProcessEnv): AppLogRotationConfig {
  return {
    maxBytes: positiveIntEnv(env.AGENT_DEVICE_APP_LOG_MAX_BYTES, DEFAULT_MAX_APP_LOG_BYTES),
    maxRotatedFiles: positiveIntEnv(env.AGENT_DEVICE_APP_LOG_MAX_FILES, DEFAULT_MAX_ROTATED_FILES),
  };
}

export function rotateAppLogIfNeeded(outPath: string, config: AppLogRotationConfig): void {
  const current = lstatAppLogFile(outPath);
  if (!current || current.size < config.maxBytes) return;
  const ledger = getOrCreateLedger(outPath);
  syncActiveFileIdentity(outPath, ledger);
  const previousActive = ledger.active;
  const previousRotated = ledger.rotated;
  const nextRotated: (TrackedAppLogFile | undefined)[] = Array.from(
    { length: config.maxRotatedFiles },
    () => undefined,
  );
  for (let index = config.maxRotatedFiles; index >= 1; index -= 1) {
    const from = index === 1 ? outPath : `${outPath}.${index - 1}`;
    const to = `${outPath}.${index}`;
    // Every retained file moves up one place or goes: one left where it was would be read as the
    // generation that belongs in that place now.
    if (lstatAppLogFile(to)) fs.unlinkSync(to);
    if (!lstatAppLogFile(from)) continue;
    fs.renameSync(from, to);
    const source = index === 1 ? previousActive : previousRotated[index - 2];
    const movedKey = readFileKey(to);
    if (source && movedKey !== undefined && source.fileKey === movedKey) {
      nextRotated[index - 1] = source;
    }
  }
  ledger.active = { fileId: createFileId() };
  ledger.rotated = nextRotated;
}

function assertAppLogFileIsNotSymbolicLink(outPath: string): void {
  void lstatAppLogFile(outPath);
}

function lstatAppLogFile(outPath: string): fs.Stats | undefined {
  const stats = lstatIfPresent(outPath);
  if (stats?.isSymbolicLink()) {
    throw new AppError('COMMAND_FAILED', `App-log file must not be a symbolic link: ${outPath}`, {
      hint: NOT_REGULAR_FILE_HINT,
    });
  }
  return stats;
}

function positiveIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Why app-log text cannot be redacted.
const APP_LOG_REDACTION_REASONS = {
  // A redaction pattern in `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` does not compile; `details.patternIndex` names the field and the pattern text is not echoed.
  redactPatternInvalid: { reason: 'app_log_redact_pattern_invalid' },
  // The configured patterns did not finish redacting a window within their deadline, so the window was refused rather than shown.
  redactionIncomplete: { reason: 'app_log_redaction_incomplete' },
} as const satisfies ReasonTable<'logs'>;

/** The window a redaction batch could not finish: shown text would carry what the rules did not reach. */
export function appLogRedactionIncompleteError(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'AGENT_DEVICE_APP_LOG_REDACT_PATTERNS did not finish redacting the app log within its deadline, so the window was refused rather than shown.',
    { reason: APP_LOG_REDACTION_REASONS.redactionIncomplete.reason },
  );
}

/** The refused-window reason for callers that report one without carrying the error. */
export function appLogRedactionIncompleteReason(): string {
  return APP_LOG_REDACTION_REASONS.redactionIncomplete.reason;
}

/**
 * The host's configured rules, resolved once. An invalid entry is a typed refusal carrying the
 * field's position, never the pattern text, which can quote the secret the rule protects.
 */
export function resolveAppLogRedactionPatterns(env: NodeJS.ProcessEnv): RegExp[] {
  // `patternIndex` is the field's position in the variable, empty fields included.
  return splitTopLevelPatternList(env.AGENT_DEVICE_APP_LOG_REDACT_PATTERNS ?? '')
    .map((part, patternIndex) => ({ pattern: part.trim(), patternIndex }))
    .filter(({ pattern }) => pattern.length > 0)
    .map(({ pattern, patternIndex }) => {
      try {
        return new RegExp(pattern, 'gi');
      } catch {
        // The pattern text and the engine's message can quote the secret the rule protects.
        throw new AppError(
          'INVALID_ARGS',
          `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS entry ${patternIndex + 1} is not a valid regular expression`,
          { reason: APP_LOG_REDACTION_REASONS.redactPatternInvalid.reason, patternIndex },
        );
      }
    });
}

/**
 * One regex token: an escape, a whole character class, a `{m}`/`{m,}`/`{m,n}` quantifier, or one
 * other character. Only parentheses nest; a brace that is not a quantifier is a literal.
 */
const PATTERN_TOKEN_RE = /\\[\s\S]?|\[(?:\\[\s\S]|[^\]\\])*\]?|\{\d+(?:,\d*)?\}|[\s\S]/g;

function splitTopLevelPatternList(value: string): string[] {
  const parts: string[] = [''];
  let depth = 0;
  for (const [token] of value.matchAll(PATTERN_TOKEN_RE)) {
    if (token === ',' && depth === 0) {
      parts.push('');
      continue;
    }
    if (token === '(') depth += 1;
    else if (token === ')') depth = Math.max(0, depth - 1);
    parts[parts.length - 1] += token;
  }
  return parts;
}

/**
 * Redacts one line segment as the app-log sink does: a complete line includes its newline.
 * `onMatch`, when given, hears every match — including one whose replacement equals the text it
 * covers, which comparing the outputs cannot see.
 */
export function redactAppLogText(
  chunk: string,
  patterns: readonly RegExp[],
  onMatch?: () => void,
): string {
  return patterns.reduce(
    (output, pattern) =>
      output.replace(pattern, () => {
        onMatch?.();
        return '[REDACTED]';
      }),
    chunk,
  );
}

/**
 * Redacts text that was never written through the sink, with the sink's segmentation: each complete
 * line with its newline, then the final fragment. A pattern that consumes a line terminator matches
 * here as it matches in the live log.
 */
export function redactCompleteAppLogText(
  text: string,
  patterns: readonly RegExp[],
  onMatch?: () => void,
): string {
  const lines = text.split('\n');
  const fragment = lines.pop() ?? '';
  return [
    ...lines.map((line) => redactAppLogText(`${line}\n`, patterns, onMatch)),
    redactAppLogText(fragment, patterns, onMatch),
  ].join('');
}

/**
 * Retention window for a session's `app.log`, so a `logs read` cursor survives rotation without a
 * sidecar file.
 *
 * Each retained file gets a daemon-minted `fileId` paired with its on-disk `dev:ino` key. A cursor
 * names `<fileId>-<offset>` (or `<fileId>-<offset>-s` when skipping the remainder of an already
 * emitted clipped line). Rotation moves the tracked identity with the renamed file so cursors into
 * `app.log` keep resolving in `app.log.1`, and `logs clear` mints a fresh identity before
 * truncating so OS inode reuse never makes an earlier cursor resolve into new log lines.
 *
 * Rotation, clearing, and reading are synchronous within the daemon, and untracked rotated files
 * (for example leftovers from another writer) are ignored rather than failing reads.
 */

const MAX_TRACKED_APP_LOGS = 256;
const CURSOR_PATTERN = /^([0-9a-f]+)-(\d+)(-s)?$/;

/** Why `logs read` refuses to place a cursor in the retained app log. */
export const APP_LOG_WINDOW_REASONS = {
  // The cursor names a position that `logs clear` or rotation removed. `details.earliestCursor` is
  // the oldest position still readable.
  cursorExpired: { reason: 'APP_LOG_CURSOR_EXPIRED' },
} as const satisfies ReasonTable<'logs'>;

export type AppLogCursor = Readonly<{
  fileId: string;
  offset: number;
  /** True after a long line's clipped prefix was emitted and the reader is skipping its tail. */
  skipLineTail?: boolean;
}>;

export type AppLogWindow = Readonly<{
  /** The identity the active file holds, whether or not that file exists yet. */
  activeFileId: string;
  /** Retained files that exist, oldest first. */
  files: readonly Readonly<{ fileId: string; path: string }>[];
  /** Oldest position that still resolves. */
  earliest: AppLogCursor;
}>;

type TrackedAppLogFile = {
  fileId: string;
  fileKey?: string;
};

type AppLogLedger = {
  active: TrackedAppLogFile;
  /** Rotated files, indexed from `app.log.1` at index 0. */
  rotated: (TrackedAppLogFile | undefined)[];
};

const appLogLedgers = new Map<string, AppLogLedger>();

export function formatAppLogCursor(cursor: AppLogCursor): string {
  return cursor.skipLineTail
    ? `${cursor.fileId}-${cursor.offset}-s`
    : `${cursor.fileId}-${cursor.offset}`;
}

export function parseAppLogCursor(value: string): AppLogCursor {
  const match = CURSOR_PATTERN.exec(value.trim());
  const offset = Number(match?.[2]);
  if (!match?.[1] || !Number.isSafeInteger(offset)) {
    throw new AppError(
      'INVALID_ARGS',
      'logs read cursor must be a cursor that a logs command returned.',
    );
  }
  return match[3] ? { fileId: match[1], offset, skipLineTail: true } : { fileId: match[1], offset };
}

/** Resolve the retained files in read order, checking each tracked identity against disk. */
export function readAppLogWindow(logPath: string): AppLogWindow {
  const ledger = getOrCreateLedger(logPath);
  const activeKey = syncActiveFileIdentity(logPath, ledger);
  const files: { fileId: string; path: string }[] = [];
  for (let index = 1; index <= ledger.rotated.length; index += 1) {
    const tracked = ledger.rotated[index - 1];
    if (!tracked?.fileKey) break;
    const rotatedPath = `${logPath}.${index}`;
    if (readFileKey(rotatedPath) !== tracked.fileKey) break;
    files.unshift({ fileId: tracked.fileId, path: rotatedPath });
  }
  if (activeKey !== undefined) {
    files.push({ fileId: ledger.active.fileId, path: logPath });
  }
  return {
    activeFileId: ledger.active.fileId,
    files,
    earliest: {
      fileId: files[0]?.fileId ?? ledger.active.fileId,
      offset: 0,
    },
  };
}

/** Called before `logs clear` truncates or removes files, so no earlier cursor resolves afterwards. */
export function resetAppLogIdentity(logPath: string): void {
  const key = path.resolve(logPath);
  appLogLedgers.delete(key);
  setLedger(key, { active: { fileId: createFileId() }, rotated: [] });
}

export function appLogCursorExpiredError(cursor: AppLogCursor, earliest: AppLogCursor): AppError {
  const earliestCursor = formatAppLogCursor(earliest);
  return new AppError(
    'COMMAND_FAILED',
    `logs read cursor ${formatAppLogCursor(cursor)} is outside the retained app log; lines before cursor ${earliestCursor} were cleared or rotated out.`,
    {
      reason: APP_LOG_WINDOW_REASONS.cursorExpired.reason,
      cursor: formatAppLogCursor(cursor),
      earliestCursor,
      hint: `Resume with cursor ${earliestCursor}, the oldest retained line; earlier lines are no longer available.`,
    },
  );
}

function getOrCreateLedger(logPath: string): AppLogLedger {
  const key = path.resolve(logPath);
  const existing = appLogLedgers.get(key);
  if (existing) {
    appLogLedgers.delete(key);
    appLogLedgers.set(key, existing);
    return existing;
  }
  const created: AppLogLedger = { active: { fileId: createFileId() }, rotated: [] };
  setLedger(key, created);
  return created;
}

function setLedger(key: string, ledger: AppLogLedger): void {
  if (appLogLedgers.size >= MAX_TRACKED_APP_LOGS) {
    const oldest = appLogLedgers.keys().next().value;
    if (oldest !== undefined) appLogLedgers.delete(oldest);
  }
  appLogLedgers.set(key, ledger);
}

/**
 * Bind an uncreated active file's identity once it appears, and mint a fresh identity if the
 * active file was externally replaced or removed.
 */
function syncActiveFileIdentity(logPath: string, ledger: AppLogLedger): string | undefined {
  const activeKey = readFileKey(logPath);
  if (ledger.active.fileKey === undefined) {
    if (activeKey !== undefined) ledger.active.fileKey = activeKey;
    return activeKey;
  }
  if (activeKey !== ledger.active.fileKey) {
    ledger.active =
      activeKey !== undefined
        ? { fileId: createFileId(), fileKey: activeKey }
        : { fileId: createFileId() };
  }
  return activeKey;
}

function createFileId(): string {
  return randomUUID().replaceAll('-', '').slice(0, 12);
}

/** Device and inode of the file at this path, which a rename keeps and a new file never shares. */
function readFileKey(filePath: string): string | undefined {
  try {
    const stats = fs.lstatSync(filePath, { bigint: true });
    if (stats.isSymbolicLink()) {
      throw new AppError(
        'COMMAND_FAILED',
        `App-log file must not be a symbolic link: ${filePath}`,
        {
          hint: NOT_REGULAR_FILE_HINT,
        },
      );
    }
    return `${stats.dev}:${stats.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
