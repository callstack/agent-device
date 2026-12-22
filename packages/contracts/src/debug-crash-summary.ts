import type { DebugCrashesResult, DebugCrashOutcome } from './debug-crashes.ts';

/** The counts and message of a pull, read from its reports so they cannot disagree with them. */
export function summarizeDebugCrashPull(
  reports: readonly Readonly<{ outcome?: unknown }>[],
  outDir?: string,
): Pick<DebugCrashesResult, 'pulledCount' | 'message'> {
  const count = (outcome: DebugCrashOutcome['outcome']) =>
    reports.filter((report) => report.outcome === outcome).length;
  const pulledCount = count('pulled');
  const failed = count('failed');
  const notAttempted = count('not-attempted');
  const missed = [
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(notAttempted > 0 ? [`${notAttempted} not attempted`] : []),
  ];
  const total = missed.length > 0 ? ` of ${reports.length}` : '';
  const noun = `crash report${reports.length === 1 ? '' : 's'}`;
  const destination = outDir ? ` -> ${outDir}` : '';
  const suffix = missed.length > 0 ? ` (${missed.join(', ')})` : '';
  return { pulledCount, message: `Pulled ${pulledCount}${total} ${noun}${destination}${suffix}` };
}
