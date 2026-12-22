import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DebugCrashesResult, DebugCrashOutcome } from './debug-crashes.ts';

const DEBUG_CRASHES_REASONS = {
  // `debug crashes --out` selected reports but saved none. `details.reports` gives the outcome and reason of each one.
  noneCopied: { reason: 'debug_crashes_none_copied' },
} as const satisfies ReasonTable<'debug'>;

const SAVE_HINT =
  'A report could not be saved. Check the output directory and the connection to the daemon, then retry.';

/**
 * The counts, message and warnings of a pull, read from its reports so they cannot disagree with
 * them. Every stage that can change an outcome calls it, and it throws once no selected report is
 * left. A pull that selected nothing asked for nothing, so it succeeds.
 */
export function summarizeDebugCrashPull(
  reports: readonly Readonly<{ outcome?: unknown; reason?: unknown }>[],
  options: Readonly<{
    outDir?: string;
    warnings?: readonly string[];
    /** The last failure of this stage. */
    error?: unknown;
    hint?: string;
  }> = {},
): Pick<DebugCrashesResult, 'pulledCount' | 'message' | 'warnings'> {
  const count = (outcome: DebugCrashOutcome['outcome']) =>
    reports.filter((report) => report.outcome === outcome).length;
  const pulledCount = count('pulled');
  const failure = options.error === undefined ? undefined : asAppError(options.error);
  const unsaved = failure || reports.some((report) => report.reason === 'not-delivered');
  const hint =
    options.hint ??
    (typeof failure?.details?.hint === 'string' ? failure.details.hint : undefined) ??
    (unsaved ? SAVE_HINT : undefined);
  if (reports.length > 0 && pulledCount === 0) {
    throw new AppError(
      'COMMAND_FAILED',
      'Failed to copy any crash report',
      { ...failure?.details, reason: DEBUG_CRASHES_REASONS.noneCopied.reason, reports, hint },
      failure,
    );
  }
  const warnings = [...new Set([...(options.warnings ?? []), ...(hint ? [hint] : [])])];
  return {
    pulledCount,
    message: formatPullMessage(reports.length, pulledCount, count('failed'), options.outDir),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function formatPullMessage(
  total: number,
  pulled: number,
  failed: number,
  outDir: string | undefined,
): string {
  if (total === 0) return 'No matching crash reports; nothing was copied';
  const notAttempted = total - pulled - failed;
  const missed = [
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(notAttempted > 0 ? [`${notAttempted} not attempted`] : []),
  ];
  const noun = `crash report${total === 1 ? '' : 's'}`;
  const destination = outDir ? ` -> ${outDir}` : '';
  return missed.length === 0
    ? `Pulled ${pulled} ${noun}${destination}`
    : `Pulled ${pulled} of ${total} ${noun}${destination} (${missed.join(', ')})`;
}
