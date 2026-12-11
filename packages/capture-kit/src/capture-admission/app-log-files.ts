import fs from 'node:fs';
import path from 'node:path';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { lstatIfPresent, NOT_REGULAR_FILE_HINT } from '@agent-device/host-kit/file';

const DEFAULT_MAX_APP_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 1;

export type AppLogRotationConfig = Readonly<{
  maxBytes: number;
  maxRotatedFiles: number;
}>;

/** Shared lower-level file policy for daemon markers and runtime output sinks. */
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
  for (let index = config.maxRotatedFiles; index >= 1; index -= 1) {
    const from = index === 1 ? outPath : `${outPath}.${index - 1}`;
    const to = `${outPath}.${index}`;
    if (!lstatAppLogFile(from)) continue;
    if (lstatAppLogFile(to)) fs.unlinkSync(to);
    fs.renameSync(from, to);
  }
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
