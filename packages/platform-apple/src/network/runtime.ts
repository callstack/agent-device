import path from 'node:path';
import type { NetworkDump } from '@agent-device/contracts/network-traffic';
import type {
  NetworkDumpInput,
  NetworkDumpResult,
  NetworkScanRedaction,
} from '@agent-device/contracts/network-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';
import {
  mergeNetworkScans,
  readAdmittedNetworkScan,
  type NetworkScan,
} from '@agent-device/capture-kit';
import { redactCompleteAppLogText } from '@agent-device/capture-kit/app-log-files';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, isRequestCanceledError, type ReasonTable } from '@agent-device/kernel/errors';
import { readSimctlContainerPath, scopeSimctlArgsForDevice } from '../core/simctl.ts';
import { backendForAppleDevice } from '../logs/backend.ts';
import { buildSimulatorAppHistoryPredicate } from '../logs/log-predicate.ts';

export async function dumpAppleNetworkTraffic(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  signal: AbortSignal,
): Promise<NetworkDumpResult> {
  const backend = backendForAppleDevice(device);
  const recent = await host.appLogs.readRecent(input, input.maxScanLines);
  const redaction = host.networkScanRedaction;
  let scan = readAdmittedNetworkScan(
    recent.text,
    {
      ...input,
      path: recent.path,
      exists: recent.exists,
      lineNumberOffset: recent.skippedLines,
      backend,
    },
    redaction,
  );
  const notes: string[] = [];
  // An unredactable configuration refuses the live window before any line is parsed.
  if (redaction.status === 'unredactable' && recent.text.trim()) {
    notes.push(UNREDACTABLE_LIVE_NOTE);
  }
  if (canRecoverSimulator(device, input, scan.dump)) {
    const recovery = await recoverSimulatorTraffic(
      host,
      device,
      input,
      recent.path,
      signal,
      redaction,
    );
    if (recovery?.status === 'recovered') {
      scan = mergeRecoveredTraffic(notes, scan, recovery, input.maxEntries);
    } else if (recovery?.status === 'timed-out') {
      notes.push(RECOVERY_TIMED_OUT_NOTE);
    } else if (recovery?.status === 'app-path-unavailable') {
      notes.push(APP_PATH_UNAVAILABLE_NOTE);
    } else if (recovery?.status === 'unredactable') {
      notes.push(UNREDACTABLE_RECOVERY_NOTE);
    }
  }
  appendLifecycleNote(notes, device, input);
  appendUnnamedRequestNote(notes, scan.dump);
  if (scan.dump.entries.length === 0) notes.push(noEntriesNote(device));
  return Object.freeze({
    source: 'app-log',
    backend,
    dump: scan.dump,
    notes: Object.freeze(notes),
  });
}

/**
 * Traffic the recovery pass saw but could not name is still traffic, so it is
 * merged for its count alone; only a pass that found nothing at all reports the
 * window as non-network.
 */
function mergeRecoveredTraffic(
  notes: string[],
  scan: NetworkScan,
  recovery: Extract<SimulatorRecovery, { status: 'recovered' }>,
  maxEntries: number,
): NetworkScan {
  const recovered = recovery.scan.dump.entries.length;
  if (recovered === 0 && (recovery.scan.dump.unnamedRequests ?? 0) === 0) {
    if (recovery.lineCount > 0) {
      notes.push(
        `Recovered ${recovery.lineCount} recent iOS simulator app log lines from simctl log show, but none looked like HTTP traffic. This app may not emit request URLs, status, or timing into Unified Logging for this repro window.`,
      );
    }
    return scan;
  }
  if (recovered > 0) {
    notes.push(
      `Recovered ${recovered} iOS simulator HTTP entr${recovered === 1 ? 'y' : 'ies'} from simctl log show (${recovery.lineCount} app log lines scanned).`,
    );
  }
  return mergeNetworkScans(recovery.scan, scan, maxEntries);
}

const UNREDACTABLE_RECOVERY_NOTE =
  'Skipped iOS simulator log history because AGENT_DEVICE_APP_LOG_REDACT_PATTERNS holds an invalid pattern, so recovered lines could not be redacted. Fix the pattern to scan history.';

const UNREDACTABLE_LIVE_NOTE =
  'Skipped the live session app-log window because AGENT_DEVICE_APP_LOG_REDACT_PATTERNS holds an invalid pattern, so its decoded fields could not be redacted. Fix the pattern to scan the live log.';

const APP_PATH_UNAVAILABLE_NOTE =
  'Skipped iOS simulator log history because the install path of the app could not be read, so history could not be limited to this app. The dump covers only the live session app log.';

const NETWORK_HISTORY_REASONS = {
  // An app id that starts with `-` would reach simctl as an option, so history refuses to look it up.
  appIdInvalid: { reason: 'network-history-app-id-invalid' },
} as const satisfies ReasonTable<'network'>;

// Measured compact lines run to a few hundred characters; the cap bounds history memory by the scan budget.
const HISTORY_CHARS_PER_SCAN_LINE = 512;

type SimulatorRecovery =
  | Readonly<{ status: 'recovered'; scan: NetworkScan; lineCount: number }>
  | Readonly<{ status: 'timed-out' }>
  | Readonly<{ status: 'app-path-unavailable' }>
  | Readonly<{ status: 'unredactable' }>;

function canRecoverSimulator(
  device: DeviceInfo,
  input: NetworkDumpInput,
  dump: NetworkDump,
): boolean {
  return (
    isIosFamily(device) &&
    device.kind === 'simulator' &&
    Boolean(input.appBundleId) &&
    dump.entries.length === 0
  );
}

const COMPACT_LOG_HEADER = 'Timestamp               Ty Process[PID:TID]';

async function recoverSimulatorTraffic(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  appLogPath: string,
  signal: AbortSignal,
  redaction: NetworkScanRedaction,
): Promise<SimulatorRecovery | undefined> {
  const appPath = await resolveSimulatorAppPath(host, device, input.appBundleId as string, signal);
  if (appPath === undefined) return Object.freeze({ status: 'app-path-unavailable' });
  const maxStdoutChars = input.maxScanLines * HISTORY_CHARS_PER_SCAN_LINE;
  const startedAt = input.appLogSnapshot?.startedAt;
  const args = scopeSimctlArgsForDevice(device, [
    'spawn',
    device.id,
    'log',
    'show',
    '--style',
    'compact',
    '--info',
    '--predicate',
    buildSimulatorAppHistoryPredicate(appPath),
    ...(typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0
      ? ['--start', `@${Math.floor(startedAt / 1000)}`]
      : ['--last', '5m']),
  ]);
  let result: HostCommandResult;
  try {
    result = await host.appleTools.run(
      { tool: 'simctl', args, allowFailure: true, timeoutMs: 4_000, maxStdoutChars },
      signal,
    );
  } catch (error) {
    if (isCommandTimeoutError(error)) return Object.freeze({ status: 'timed-out' });
    throw error;
  }
  if (result.exitCode !== 0) return undefined;
  const kept = result.stdout
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith(COMPACT_LOG_HEADER))
    .slice(-input.maxScanLines);
  if (kept.length === 0) return undefined;
  const redacted = redactHistory(redaction, kept, result.stdout.endsWith('\n'));
  if (redacted === undefined) return Object.freeze({ status: 'unredactable' });
  const lines = redacted
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim());
  if (lines.length === 0) return undefined;
  return Object.freeze({
    status: 'recovered',
    scan: readAdmittedNetworkScan(
      `${lines.join('\n')}\n`,
      {
        ...input,
        path: `${appLogPath} (simctl log show recovery)`,
        exists: true,
        backend: 'ios-simulator',
        joinCfNetworkOutcomes: true,
      },
      redaction,
    ),
    lineCount: lines.length,
  });
}

const RECOVERY_TIMED_OUT_NOTE =
  'The iOS simulator log history (simctl log show) did not answer within 4 s, so this dump covers only the live session app log.';

/**
 * A normalized absolute path that names one `.app` bundle. A parent such as `/Applications`
 * would select the processes of every app under it, so it is never a scope.
 */
function isAppBundlePath(candidate: string): boolean {
  return (
    path.isAbsolute(candidate) &&
    path.normalize(candidate) === candidate &&
    path.basename(candidate).length > '.app'.length &&
    candidate.endsWith('.app')
  );
}

/**
 * The install path of the selected app, or `undefined` when the lookup cannot name one. History
 * is scoped by that path alone, so an unreadable path skips history instead of widening it. A
 * canceled request stops the lookup. An app id that starts with `-` is refused before it can
 * reach simctl as an option.
 */
async function resolveSimulatorAppPath(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  appBundleId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (appBundleId.startsWith('-')) {
    throw new AppError('INVALID_ARGS', 'App id must not start with "-"', {
      reason: NETWORK_HISTORY_REASONS.appIdInvalid.reason,
    });
  }
  try {
    const container = await host.appleTools.run(
      {
        tool: 'simctl',
        args: scopeSimctlArgsForDevice(device, [
          'get_app_container',
          device.id,
          appBundleId,
          'app',
        ]),
        allowFailure: true,
        timeoutMs: 4_000,
      },
      signal,
    );
    const appPath =
      container.exitCode === 0 ? readSimctlContainerPath(container.stdout) : undefined;
    return appPath !== undefined && isAppBundlePath(appPath) ? appPath : undefined;
  } catch (error) {
    if (signal.aborted || isRequestCanceledError(error) || !(error instanceof AppError))
      throw error;
    return undefined;
  }
}

/**
 * Redacts history as the live app log is redacted: each complete line with its newline, then the
 * final fragment. `undefined` means a configured pattern does not compile, so no history can be
 * returned without risking what the pattern protects.
 */
function redactHistory(
  redaction: NetworkScanRedaction,
  lines: readonly string[],
  endsWithNewline: boolean,
): string | undefined {
  if (redaction.status === 'unredactable') return undefined;
  return redactCompleteAppLogText(
    `${lines.join('\n')}${endsWithNewline ? '\n' : ''}`,
    redaction.patterns,
  );
}

/**
 * CFNetwork logs a request URL only when a connection is opened, so a request
 * that reused a keep-alive connection is reported against its connection's
 * origin with no path. Saying so keeps "this endpoint was never called" from
 * being read off a dump that could not name every request it observed.
 */
function appendUnnamedRequestNote(notes: string[], dump: NetworkDump): void {
  const againstOrigin = dump.entries.filter((entry) => entry.pathUnavailable).length;
  const unresolved = dump.unnamedRequests ?? 0;
  const observed = againstOrigin + unresolved;
  if (observed === 0) return;
  const parts = [
    `${observed} request${observed === 1 ? '' : 's'} reused a keep-alive connection, so CFNetwork logged no request URL.`,
  ];
  if (againstOrigin > 0) {
    parts.push(
      `${againstOrigin} listed against the origin the connection was opened for, without a path.`,
    );
  }
  if (unresolved > 0) {
    parts.push(
      `${unresolved} opened before this scan window and are missing from the entries entirely; scan more lines, or run logs clear --restart before the repro.`,
    );
  }
  parts.push('Absence of an endpoint in this dump does not prove it was not called.');
  notes.push(parts.join(' '));
}

function appendLifecycleNote(notes: string[], device: DeviceInfo, input: NetworkDumpInput): void {
  if (!input.appLogSnapshot) {
    notes.push(
      'Capture uses the session app log file. For fresh traffic, run logs clear --restart before reproducing requests.',
    );
  } else if (input.appLogSnapshot.state !== 'active' && notes.length === 0) {
    notes.push(
      isIosFamily(device) && device.kind === 'simulator'
        ? 'Session app log stream is inactive. The iOS simulator recovery path scanned recent simctl log history, but a fresh logs clear --restart window is still the most reliable repro loop.'
        : 'Session app log stream is inactive. Run logs clear --restart, reproduce the request window again, then rerun network dump.',
    );
  }
}

const READ_RESPONSE_VALUE_HINT =
  'The app log holds no response bodies. For a React Native app, read the value a screen received with react-devtools find <Screen>, then react-devtools inspect @c<id> (help react-devtools).';

function noEntriesNote(device: DeviceInfo): string {
  if (isIosFamily(device) && device.kind === 'simulator') {
    return `No HTTP(s) entries were found in recent iOS simulator app logs. If the app only emits non-HTTP diagnostics, inspect logs path or add app-side URLSession/network logging for per-request timing and payload details. ${READ_RESPONSE_VALUE_HINT}`;
  }
  if (isIosFamily(device)) {
    return `No HTTP(s) entries were found in recent iOS device app logs. iOS network dump only sees what the app emits into Unified Logging for this process. ${READ_RESPONSE_VALUE_HINT}`;
  }
  return 'No HTTP(s) entries were found in recent session app logs.';
}
