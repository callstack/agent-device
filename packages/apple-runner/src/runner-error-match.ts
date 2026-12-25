import type { AppError, AppErrorCode, AppErrorDetails } from '@agent-device/kernel/errors';

export type RunnerErrorDetailsMatch = (details: AppErrorDetails) => boolean;

export type RunnerErrorMatch = {
  code?: AppErrorCode;
  foreignMessageIncludesAll?: readonly string[];
  toolTextIncludesAll?: readonly string[];
  toolTextExcludesAny?: readonly string[];
  toolTextLineIncludesAll?: readonly string[];
  details?: RunnerErrorDetailsMatch;
};

export function matchesRunnerErrorRule(error: AppError, match: RunnerErrorMatch): boolean {
  if (match.code !== undefined && error.code !== match.code) return false;
  if (match.details && !match.details(error.details ?? {})) return false;
  if (!matchesToolText(error, match.toolTextIncludesAll, true)) return false;
  if (!matchesToolText(error, match.toolTextExcludesAny, false)) return false;
  if (!matchesToolTextLine(error, match.toolTextLineIncludesAll)) return false;
  if (!match.foreignMessageIncludesAll) return true;
  const message = `${error.message ?? ''}`.toLowerCase();
  return match.foreignMessageIncludesAll.every((part) => message.includes(part));
}

function runnerToolText(error: AppError): string {
  const details = error.details ?? {};
  return [error.message, details.stdout, details.stderr]
    .filter((part): part is string => typeof part === 'string')
    .join('\n')
    .toLowerCase();
}

function matchesToolText(
  error: AppError,
  parts: readonly string[] | undefined,
  expected: boolean,
): boolean {
  if (!parts) return true;
  const text = runnerToolText(error);
  return parts.every((part) => text.includes(part) === expected);
}

function matchesToolTextLine(error: AppError, parts: readonly string[] | undefined): boolean {
  if (!parts) return true;
  return runnerToolText(error)
    .split('\n')
    .some((line) => parts.every((part) => line.includes(part)));
}
