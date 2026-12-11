import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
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
  // Read before the renames: undefined makes this rotation start a new epoch.
  const continuedWindow = readVerifiedWindowRecord(outPath);
  for (let index = config.maxRotatedFiles; index >= 1; index -= 1) {
    const from = index === 1 ? outPath : `${outPath}.${index - 1}`;
    const to = `${outPath}.${index}`;
    // Every retained file moves up one place or goes: one left where it was would be read as the
    // generation that belongs in that place now.
    if (lstatAppLogFile(to)) fs.unlinkSync(to);
    if (lstatAppLogFile(from)) fs.renameSync(from, to);
  }
  recordAppLogRotation(outPath, continuedWindow, config.maxRotatedFiles);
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
export const APP_LOG_REDACTION_REASONS = {
  // A redaction pattern in `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` does not compile; `details.patternIndex` names the field and the pattern text is not echoed.
  redactPatternInvalid: { reason: 'app_log_redact_pattern_invalid' },
} as const satisfies ReasonTable<'logs'>;

/**
 * Splits `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` on commas outside groups, character classes, and
 * `{m,n}` quantifiers. Write `\,` for any other literal comma.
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

/** Redacts one line segment as the app-log sink does: a complete line includes its newline. */
export function redactAppLogText(chunk: string, patterns: readonly RegExp[]): string {
  return patterns.reduce((output, pattern) => output.replace(pattern, '[REDACTED]'), chunk);
}

/**
 * Redacts text that was never written through the sink, with the sink's segmentation: each complete
 * line with its newline, then the final fragment. A pattern that consumes a line terminator matches
 * here as it matches in the live log.
 */
export function redactCompleteAppLogText(text: string, patterns: readonly RegExp[]): string {
  const lines = text.split('\n');
  const fragment = lines.pop() ?? '';
  return [
    ...lines.map((line) => redactAppLogText(`${line}\n`, patterns)),
    redactAppLogText(fragment, patterns),
  ].join('');
}

/**
 * Retention window for a session's `app.log`, so a `logs read` cursor survives rotation.
 *
 * A cursor names an epoch, a generation, and a byte offset in that generation. `logs clear` starts
 * a new epoch. Each rotation starts a new generation, so generation `g` is the active file while
 * `g` equals the rotation count and `app.log.<rotations - g>` afterwards. A sidecar records the
 * epoch, the rotation count, how many rotated files this epoch's rotations left on disk, and the
 * identity of the file the last rotation moved to `app.log.1`. A rotated file past that count is
 * another epoch's or another configuration's leftover and is never read.
 *
 * The identity is what makes the count verifiable: the sidecar is written after the rename, so a
 * daemon that died between the two leaves a count one short, and `app.log.1` then holds a file the
 * sidecar does not name. A reader refuses that state rather than serve another generation's bytes
 * at a cursor's offset, and the next rotation starts a new epoch.
 *
 * Rotation, clearing, and reading are synchronous, so within one daemon none of them observes
 * another half done.
 */

const APP_LOG_WINDOW_SUFFIX = '.window.json';
const APP_LOG_WINDOW_VERSION = 1;
const INITIAL_EPOCH = '0';
const CURSOR_PATTERN = /^([0-9a-f]+)-(\d+)-(\d+)$/;

/** Why `logs read` refuses to place a cursor in the retained app log. */
export const APP_LOG_WINDOW_REASONS = {
  // The cursor names a position that `logs clear` or rotation removed. `details.earliestCursor` is
  // the oldest position still readable.
  cursorExpired: { reason: 'APP_LOG_CURSOR_EXPIRED' },
  // The retained app log files disagree with their window sidecar, so no cursor can be trusted.
  // Run `logs clear` to start a new window.
  windowUnverified: { reason: 'APP_LOG_WINDOW_UNVERIFIED' },
} as const satisfies ReasonTable<'logs'>;

export type AppLogCursor = Readonly<{ epoch: string; generation: number; offset: number }>;

export type AppLogWindow = Readonly<{
  epoch: string;
  /** The generation the active file holds, whether or not that file exists yet. */
  activeGeneration: number;
  /** Retained files that exist, oldest first. */
  files: readonly Readonly<{ generation: number; path: string }>[];
  /** Oldest position that still resolves. */
  earliest: AppLogCursor;
}>;

type AppLogWindowRecord = Readonly<{
  epoch: string;
  rotations: number;
  /** Rotated files, counted from `app.log.1`, that this epoch's rotations wrote. */
  retained: number;
  rotatedFileId?: string;
}>;

export function formatAppLogCursor(cursor: AppLogCursor): string {
  return `${cursor.epoch}-${cursor.generation}-${cursor.offset}`;
}

export function parseAppLogCursor(value: string): AppLogCursor {
  const match = CURSOR_PATTERN.exec(value.trim());
  const generation = Number(match?.[2]);
  const offset = Number(match?.[3]);
  if (!match?.[1] || !Number.isSafeInteger(generation) || !Number.isSafeInteger(offset)) {
    throw new AppError(
      'INVALID_ARGS',
      'logs read cursor must be a cursor that a logs command returned.',
    );
  }
  return { epoch: match[1], generation, offset };
}

/** Resolve which files hold which generations, checking the sidecar against the files. */
export function readAppLogWindow(logPath: string): AppLogWindow {
  const record = readVerifiedWindowRecord(logPath);
  const files = record ? readRetainedFiles(logPath, record) : undefined;
  if (!record || !files) {
    throw new AppError(
      'COMMAND_FAILED',
      'App log window cannot be verified: the retained files do not match their window record.',
      {
        reason: APP_LOG_WINDOW_REASONS.windowUnverified.reason,
        path: logPath,
        hint: 'Run logs clear to start a new app log window, or read the files directly.',
      },
    );
  }
  return {
    epoch: record.epoch,
    activeGeneration: record.rotations,
    files,
    earliest: {
      epoch: record.epoch,
      generation: files[0]?.generation ?? record.rotations,
      offset: 0,
    },
  };
}

/** The retained files that exist, oldest first, or undefined when the directory cannot be read. */
function readRetainedFiles(
  logPath: string,
  record: AppLogWindowRecord,
): { generation: number; path: string }[] | undefined {
  try {
    const files: { generation: number; path: string }[] = [];
    for (let index = 1; index <= record.retained; index += 1) {
      const rotatedPath = `${logPath}.${index}`;
      if (readFileId(rotatedPath) === undefined) break;
      files.unshift({ generation: record.rotations - index, path: rotatedPath });
    }
    if (readFileId(logPath) !== undefined) {
      files.push({ generation: record.rotations, path: logPath });
    }
    return files;
  } catch {
    return undefined;
  }
}

/**
 * The window record, when the files on disk agree with it. Undefined when they do not or cannot be
 * examined: a reader then refuses the window, and a rotation starts a new epoch.
 */
function readVerifiedWindowRecord(logPath: string): AppLogWindowRecord | undefined {
  try {
    const record = readWindowRecord(logPath);
    if (record === undefined) return undefined;
    const rotatedFileId = readFileId(`${logPath}.1`);
    const matches =
      record.rotations === 0
        ? rotatedFileId === undefined
        : rotatedFileId !== undefined && rotatedFileId === record.rotatedFileId;
    return matches ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Called after a rotation moved the active file to `app.log.1`. A sidecar that cannot be written
 * must not stop the log writer: the stale one no longer names `app.log.1`, so reads refuse the
 * window until the next rotation starts a new epoch.
 */
function recordAppLogRotation(
  logPath: string,
  continued: AppLogWindowRecord | undefined,
  maxRotatedFiles: number,
): void {
  try {
    writeWindowRecord(logPath, {
      epoch: continued?.epoch ?? createEpoch(),
      rotations: (continued?.rotations ?? 0) + 1,
      retained: Math.min((continued?.retained ?? 0) + 1, maxRotatedFiles),
      rotatedFileId: readFileId(`${logPath}.1`),
    });
  } catch {
    // See above: the unwritten record is detected, not trusted.
  }
}

/** Called before `logs clear` removes the files, so no cursor issued earlier resolves afterwards. */
export function startAppLogWindowEpoch(logPath: string): void {
  try {
    writeWindowRecord(logPath, { epoch: createEpoch(), rotations: 0, retained: 0 });
  } catch (error) {
    throw asAppError(error, 'COMMAND_FAILED');
  }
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

function createEpoch(): string {
  return randomUUID().replaceAll('-', '').slice(0, 12);
}

/** Device and inode of the file at this path, which a rename keeps and a new file never shares. */
function readFileId(filePath: string): string | undefined {
  try {
    const stats = fs.lstatSync(filePath, { bigint: true });
    return `${stats.dev}:${stats.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The sidecar's record, or undefined when it cannot be read as one. A log that never rotated and
 * was never cleared has no sidecar.
 */
function readWindowRecord(logPath: string): AppLogWindowRecord | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(`${logPath}${APP_LOG_WINDOW_SUFFIX}`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { epoch: INITIAL_EPOCH, rotations: 0, retained: 0 };
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (parsed?.version !== APP_LOG_WINDOW_VERSION) return undefined;
    const { epoch, rotations, retained, rotatedFileId } = parsed;
    if (typeof epoch !== 'string' || !/^[0-9a-f]+$/.test(epoch)) return undefined;
    if (!isCount(rotations) || !isCount(retained) || retained > rotations) return undefined;
    if (rotations > 0 && retained === 0) return undefined;
    if (rotatedFileId !== undefined && typeof rotatedFileId !== 'string') return undefined;
    return {
      epoch,
      rotations,
      retained,
      ...(rotatedFileId !== undefined ? { rotatedFileId } : {}),
    };
  } catch {
    return undefined;
  }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function writeWindowRecord(logPath: string, record: AppLogWindowRecord): void {
  const windowPath = `${logPath}${APP_LOG_WINDOW_SUFFIX}`;
  const tmpPath = `${windowPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ version: APP_LOG_WINDOW_VERSION, ...record }), {
      encoding: 'utf8',
      flag: 'wx',
    });
    fs.renameSync(tmpPath, windowPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // The write error below is the one worth reporting.
    }
    throw error;
  }
}
