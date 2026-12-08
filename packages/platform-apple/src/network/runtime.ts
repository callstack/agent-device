import type { NetworkDump } from '@agent-device/contracts/network-traffic';
import type { NetworkDumpInput, NetworkDumpResult } from '@agent-device/contracts/network-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type {
  HostCommandResult,
  ScopedSimctlArgs,
} from '@agent-device/contracts/platform-runtime-host';
import {
  mergeNetworkScans,
  readRecentNetworkTrafficFromText,
  type NetworkScan,
} from '@agent-device/capture-kit';
import path from 'node:path';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';
import { hostFileStat } from '@agent-device/host-kit/host-file';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { readSimctlContainerPath, scopeSimctlArgsForDevice } from '../core/simctl.ts';
import { backendForAppleDevice } from '../logs/backend.ts';

export async function dumpAppleNetworkTraffic(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  signal: AbortSignal,
): Promise<NetworkDumpResult> {
  const backend = backendForAppleDevice(device);
  const recent = await host.appLogs.readRecent(input.sessionId, input.maxScanLines);
  let scan = readRecentNetworkTrafficFromText(recent.text, {
    ...input,
    path: recent.path,
    exists: recent.exists,
    lineNumberOffset: recent.skippedLines,
    backend,
  });
  const notes: string[] = [];
  if (canRecoverSimulator(device, input, scan.dump)) {
    const recovery = await recoverSimulatorTraffic(host, device, input, recent.path, signal);
    if (recovery === 'timed-out') notes.push(RECOVERY_TIMED_OUT_NOTE);
    else if (recovery) scan = mergeRecoveredTraffic(notes, scan, recovery, input.maxEntries);
  }
  appendLifecycleNote(notes, device, input);
  appendUnnamedRequestNote(notes, scan.dump);
  if (scan.dump.entries.length === 0) {
    notes.push(noEntriesNote(device));
    if (await bundlesReactNative(host, device, input, signal))
      notes.push(REACT_NATIVE_NO_ENTRIES_NOTE);
  }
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
  recovery: { scan: NetworkScan; lineCount: number },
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

async function recoverSimulatorTraffic(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  appLogPath: string,
  signal: AbortSignal,
): Promise<{ scan: NetworkScan; lineCount: number } | 'timed-out' | undefined> {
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
    buildPredicate(input.appBundleId as string),
    ...(typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0
      ? ['--start', `@${Math.floor(startedAt / 1000)}`]
      : ['--last', '5m']),
  ]);
  const result = await readSimctl(host, args, 4_000, signal);
  if (!result) return 'timed-out';
  if (result.exitCode !== 0 || !result.stdout.trim()) return undefined;
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        line.trim() && !line.trim().startsWith('Timestamp               Ty Process[PID:TID]'),
    );
  if (lines.length === 0) return undefined;
  return {
    scan: readRecentNetworkTrafficFromText(`${lines.join('\n')}\n`, {
      ...input,
      path: `${appLogPath} (simctl log show recovery)`,
      exists: true,
      backend: 'ios-simulator',
    }),
    lineCount: lines.length,
  };
}

const RECOVERY_TIMED_OUT_NOTE =
  'The iOS simulator log history (simctl log show) did not answer within 4 s, so this dump covers only the live session app log.';

/**
 * A best-effort simctl read: undefined when it ran out of time, so a slow host degrades the dump
 * to what it already has instead of failing it.
 */
async function readSimctl(
  host: PlatformRuntimeHost,
  args: ScopedSimctlArgs,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<HostCommandResult | undefined> {
  try {
    return await host.appleTools.run(
      { tool: 'simctl', args, allowFailure: true, timeoutMs },
      signal,
    );
  } catch (error) {
    if (isCommandTimeoutError(error)) return undefined;
    throw error;
  }
}

function buildPredicate(appBundleId: string): string {
  const value = appBundleId.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`);
  return [
    `subsystem == "${value}"`,
    `subsystem CONTAINS "${value}"`,
    `processImagePath ENDSWITH[c] "/${value}"`,
    `senderImagePath ENDSWITH[c] "/${value}"`,
  ].join(' OR ');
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

const REACT_NATIVE_NO_ENTRIES_NOTE =
  'This app bundles React Native, and the app log holds no response bodies. To read the value a screen received, run react-devtools find <Screen>, then react-devtools inspect @c<id>: its props and state hold the parsed response (help react-devtools).';

/** React Native ships its JavaScript engine (Hermes) or React itself as an embedded framework. */
const REACT_NATIVE_FRAMEWORKS = ['hermesvm.framework', 'hermes.framework', 'React.framework'];

/**
 * Whether the session app on a local iOS simulator embeds a React Native runtime, read from the
 * installed bundle. An app this cannot read counts as not React Native.
 */
async function bundlesReactNative(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isIosFamily(device) || device.kind !== 'simulator' || !input.appBundleId) return false;
  const container = await readSimctl(
    host,
    scopeSimctlArgsForDevice(device, ['get_app_container', device.id, input.appBundleId, 'app']),
    2_000,
    signal,
  );
  const appPath = container?.exitCode === 0 ? readSimctlContainerPath(container.stdout) : undefined;
  if (!appPath) return false;
  const found = await Promise.all(
    REACT_NATIVE_FRAMEWORKS.map((name) =>
      hostFileStat(path.join(appPath, 'Frameworks', name)).then(
        (stat) => stat.isDirectory(),
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

function noEntriesNote(device: DeviceInfo): string {
  if (isIosFamily(device) && device.kind === 'simulator') {
    return 'No HTTP(s) entries were found in recent iOS simulator app logs. If the app only emits non-HTTP diagnostics, inspect logs path or add app-side URLSession/network logging for per-request timing and payload details.';
  }
  if (isIosFamily(device)) {
    return 'No HTTP(s) entries were found in recent iOS device app logs. iOS network dump only sees what the app emits into Unified Logging for this process.';
  }
  return 'No HTTP(s) entries were found in recent session app logs.';
}
