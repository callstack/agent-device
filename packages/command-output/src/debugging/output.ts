import type { CommandName } from '@agent-device/command-surface';
import type { DebugCrashesResult, DebugSymbolsResult } from '@agent-device/contracts/observability';
import { resultOutput, type CliOutputFormatter, type CliOutput } from '../output-common.ts';

function debugCliOutput(result: DebugSymbolsResult | DebugCrashesResult): CliOutput {
  if ('kind' in result && result.kind === 'debugCrashes') {
    return debugCrashesCliOutput(result);
  }
  return debugSymbolsCliOutput(result);
}

function debugCrashesCliOutput(result: DebugCrashesResult): CliOutput {
  const lines = [result.message];
  for (const artifact of result.artifacts) {
    const timestamp = artifact.modifiedAt ?? 'unknown';
    const destination = artifact.localPath ? ` -> ${artifact.localPath}` : '';
    lines.push(`${artifact.category}  ${timestamp}  ${artifact.relativePath}${destination}`);
  }
  return { data: result, text: lines.join('\n') };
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
