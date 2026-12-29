import type { AppError, AppErrorCode, AppErrorDetails } from '@agent-device/kernel/errors';

/**
 * Details evidence a rule requires beyond code and message. A predicate rather than a
 * fixed vocabulary because the useful evidence is a shape: a recorded deadline, a
 * preflight marker, a runner error code. Every predicate below names one.
 */
export type RunnerErrorDetailsMatch = (details: AppErrorDetails) => boolean;

export type RunnerErrorMatch = {
  /** Required `AppError.code`; absent = any AppError. */
  code?: AppErrorCode;
  /** Every entry must appear in lowercased message (for foreign runtime text copied into message). */
  foreignMessageIncludesAll?: readonly string[];
  /** Every entry must appear in lowercased runnerToolText (message plus tool stdout/stderr). */
  toolTextIncludesAll?: readonly string[];
  /** No entry may appear in lowercased runnerToolText (message plus tool stdout/stderr). */
  toolTextExcludesAny?: readonly string[];
  /** Every entry must appear in the SAME line of lowercased runnerToolText (#2688 review). */
  toolTextLineIncludesAll?: readonly string[];
  /** Required details evidence beyond code/message. */
  details?: RunnerErrorDetailsMatch;
};

export function matchesRunnerErrorRule(error: AppError, match: RunnerErrorMatch): boolean {
  if (match.code !== undefined && error.code !== match.code) return false;
  if (match.details !== undefined && !match.details(error.details ?? {})) return false;
  if (match.toolTextIncludesAll) {
    const text = runnerToolText(error);
    if (!match.toolTextIncludesAll.every((part) => text.includes(part))) return false;
  }
  if (match.toolTextExcludesAny) {
    const text = runnerToolText(error);
    if (match.toolTextExcludesAny.some((part) => text.includes(part))) return false;
  }
  if (
    match.toolTextLineIncludesAll &&
    !matchesRunnerToolTextLine(error, match.toolTextLineIncludesAll)
  ) {
    return false;
  }
  if (!match.foreignMessageIncludesAll) return true;
  const message = `${error.message ?? ''}`.toLowerCase();
  return match.foreignMessageIncludesAll.every((part) => message.includes(part));
}

/**
 * The only text a startup rule may read: our message plus the tool's own `stdout` and `stderr`
 * (#2680). The rest of `details` is deliberately out of reach — `cmd`/`args` describe what we were
 * asked to run, and `reason`/`hint` are this classifier's own output, which a re-wrapped failure
 * would otherwise find and match again.
 */
function runnerToolText(error: AppError): string {
  const details = error.details ?? {};
  return [error.message, details.stdout, details.stderr]
    .filter((part): part is string => typeof part === 'string')
    .join('\n')
    .toLowerCase();
}

/**
 * The same haystack read one line at a time, so a row can require its phrases to be in one sentence
 * rather than merely in one file (#2688 review). A captured build log is thousands of lines long, and
 * two unrelated lines can hold any pair of words.
 */
function matchesRunnerToolTextLine(error: AppError, parts: readonly string[]): boolean {
  return runnerToolText(error)
    .split('\n')
    .some((line) => parts.every((part) => line.includes(part)));
}
