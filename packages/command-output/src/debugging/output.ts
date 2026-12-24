import type { CommandName } from '@agent-device/command-surface';
import type {
  DebugCrashArtifact,
  DebugCrashesResult,
  DebugSymbolsResult,
} from '@agent-device/contracts/observability';
import { resultOutput, type CliOutputFormatter, type CliOutput } from '../output-common.ts';

function debugCliOutput(result: DebugSymbolsResult | DebugCrashesResult): CliOutput {
  if ('kind' in result && result.kind === 'debugCrashes') {
    return debugCrashesCliOutput(result);
  }
  return debugSymbolsCliOutput(result);
}

function debugCrashesCliOutput(result: DebugCrashesResult): CliOutput {
  const lines = [result.message];
  for (const report of result.reports) {
    const timestamp = report.modifiedAt ?? 'unknown';
    lines.push(
      `${report.category}  ${timestamp}  ${report.relativePath}${formatCrashOutcome(report)}`,
    );
  }
  return { data: result, text: lines.join('\n') };
}

function formatCrashOutcome(report: DebugCrashArtifact): string {
  switch (report.outcome) {
    case 'pulled':
      return ` -> ${report.localPath}`;
    case 'failed':
      return `  failed: ${report.reason}`;
    case 'not-attempted':
      return `  not attempted: ${report.reason}`;
    default:
      return '';
  }
}

function debugSymbolsCliOutput(result: DebugSymbolsResult): CliOutput {
  const lines = [result.outPath, result.message];
  lines.push(...formatDebugCrashSummary(result));
  for (const image of result.matchedImages) {
    lines.push(`Matched: ${image.name} ${image.uuid}${image.arch ? ` ${image.arch}` : ''}`);
  }
  // Response warnings are printed once by the dispatcher.
  return { data: result, text: lines.join('\n') };
}

export const debuggingCliOutputFormatters = {
  debug: resultOutput(debugCliOutput),
} as const satisfies Partial<Record<CommandName, CliOutputFormatter>>;

function formatDebugCrashSummary(result: DebugSymbolsResult): string[] {
  const crash = result.crash;
  const lines = [
    `Crash: ${crash.appName ?? 'unknown app'}${crash.crashedThread === undefined ? '' : ` thread ${crash.crashedThread}`}`,
  ];
  if (crash.bundleId) lines.push(`Bundle: ${crash.bundleId}`);
  if (crash.exceptionType) lines.push(`Exception: ${crash.exceptionType}`);
  if (crash.terminationReason) lines.push(`Termination: ${crash.terminationReason}`);
  for (const frame of crash.topFrames) {
    lines.push(`Frame ${frame.index}: ${frame.image} ${frame.symbol ?? frame.address}`);
  }
  for (const finding of crash.findings) {
    lines.push(`Finding: ${finding}`);
  }
  return lines;
}
