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
  // An unredactable configuration disables the scan before any history subprocess runs. One note
  // names the disabled scan; the dump never claims a search that did not run, and never claims
  // traffic the unread windows might have held.
  const windowRefused = redaction.status === 'unredactable';
  if (windowRefused) {
    notes.push(
      canRecoverSimulator(device, input, scan.dump)
        ? UNREDACTABLE_SIMULATOR_NOTE
        : UNREDACTABLE_LIVE_NOTE,
    );
  } else if (canRecoverSimulator(device, input, scan.dump)) {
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
    }
  }
  appendLifecycleNote(notes, device, input);
  appendUnnamedRequestNote(notes, scan.dump);
  if (scan.dump.entries.length === 0 && !windowRefused) notes.push(noEntriesNote(device));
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

const UNREDACTABLE_SIMULATOR_NOTE =
  'Skipped iOS simulator log history and the live session app log because the scan was disabled: the configured redaction pattern could not compile. Fix the pattern to scan logs.';

const UNREDACTABLE_LIVE_NOTE =
  'Skipped the live session app log because the scan was disabled: the configured redaction pattern could not compile. Fix the pattern to scan logs.';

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
  | Readonly<{ status: 'app-path-unavailable' }>;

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
  redaction: Extract<NetworkScanRedaction, { status: 'configured' }>,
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
  // History keeps its original text, each kept line with its own termination: the scan's renderer
  // meets the rules on the physical records, and a sequential pre-replacement here would consume
  // part of a value an anchored or escaped rule must match whole. The source's last segment is
  // the fragment and carries none; filtering a final blank or ignored fragment does not take the
  // kept lines' terminators with them.
  const segments = result.stdout.split('\n');
  const fragment = segments.pop() ?? '';
  const isHistoryLine = (line: string) =>
    line.trim() !== '' && !line.trim().startsWith(COMPACT_LOG_HEADER);
  // The eligible records are assembled with their actual terminators first, and the budget caps
  // the assembled set: an eligible final fragment counts against it like any other record.
  const eligible = segments.filter(isHistoryLine).map((line) => `${line}\n`);
  if (isHistoryLine(fragment)) eligible.push(fragment);
  const kept = eligible.slice(-input.maxScanLines);
  const text = kept.join('');
  if (!text.trim()) return undefined;
  return Object.freeze({
    status: 'recovered',
    scan: readAdmittedNetworkScan(
      text,
      {
        ...input,
        path: `${appLogPath} (simctl log show recovery)`,
        exists: true,
        backend: 'ios-simulator',
        joinCfNetworkOutcomes: true,
      },
      redaction,
    ),
    lineCount: kept.length,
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
