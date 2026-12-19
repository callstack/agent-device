import type {
  HostCommandRequest,
  HostCommandResult,
} from '@agent-device/contracts/platform-runtime-host';
import type {
  NetworkDumpInput,
  NetworkDumpResult,
  NetworkScanRedaction,
} from '@agent-device/contracts/network-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  mergeNetworkScans,
  readAdmittedNetworkScan,
  type NetworkScan,
} from '@agent-device/capture-kit';
import { redactCompleteAppLogText } from '@agent-device/capture-kit/app-log-files';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import { assertAndroidLogPackageSafe } from '../logs/package-name.ts';

type RecoveryContext = Readonly<{
  reason: 'inactive' | 'stale-active';
  trackedPid?: string;
}>;

export async function dumpAndroidNetworkTraffic(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  signal: AbortSignal,
): Promise<NetworkDumpResult> {
  const recent = await host.appLogs.readRecent(input, input.maxScanLines);
  const redaction = host.networkScanRedaction;
  const liveScan = readAdmittedNetworkScan(
    recent.text,
    {
      ...input,
      path: recent.path,
      exists: recent.exists,
      lineNumberOffset: recent.skippedLines,
      backend: 'android',
    },
    redaction,
  );
  const notes: string[] = [];
  // An unredactable configuration disables the scan before any window is read: no marker, pid,
  // or logcat query runs, and one note names the disabled scan. The note never claims a search
  // that did not run, and never claims traffic the unread windows might have held.
  const windowRefused = redaction.status === 'unredactable';
  const context = windowRefused ? undefined : await recoveryContext(host, device, input, signal);
  const scan = windowRefused
    ? liveScan
    : await mergeRecoveredLogcatTraffic(
        notes,
        liveScan,
        host,
        device,
        input,
        recent.path,
        signal,
        context,
        redaction,
      );
  if (windowRefused) notes.push(UNREDACTABLE_WINDOW_NOTE);
  if (!input.appLogSnapshot) {
    notes.push(
      'Capture uses the session app log file. For fresh traffic, run logs clear --restart before reproducing requests.',
    );
  } else if (input.appLogSnapshot.state !== 'active' && notes.length === 0) {
    notes.push(
      'Session app log stream is inactive. Run logs clear --restart, reproduce the request window again, then rerun network dump.',
    );
  }
  if (scan.dump.entries.length === 0 && !windowRefused) {
    notes.push('No HTTP(s) entries were found in recent session app logs.');
  }
  return Object.freeze({
    source: 'app-log',
    backend: 'android',
    dump: scan.dump,
    notes: Object.freeze(notes),
  });
}

/**
 * The logcat recovery window over the live scan: its entries merged recovery-first, with the note
 * naming the recovered PID set. An ineligible or empty recovery returns the scan unchanged.
 */
async function mergeRecoveredLogcatTraffic(
  notes: string[],
  scan: NetworkScan,
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  appLogPath: string,
  signal: AbortSignal,
  context: RecoveryContext | undefined,
  redaction: NetworkScanRedaction,
): Promise<NetworkScan> {
  if (!context || !input.appBundleId) return scan;
  assertAndroidLogPackageSafe(input.appBundleId);
  const recovered = await recoverPackageTraffic(
    host,
    device,
    input.appBundleId,
    redaction.status === 'configured' ? redaction.patterns : undefined,
    signal,
  );
  if (!recovered) return scan;
  const recoveryScan = readAdmittedNetworkScan(
    recovered.text,
    {
      ...input,
      path: `${appLogPath} (adb logcat recovery)`,
      exists: true,
      backend: 'android',
    },
    redaction,
  );
  if (recoveryScan.dump.entries.length === 0) return scan;
  notes.push(
    context.reason === 'stale-active'
      ? `Session app log stream was still bound to prior Android PID ${context.trackedPid}. Recovered recent Android HTTP entries from adb logcat for PID set ${recovered.pids.join(', ')}.`
      : `Session app log stream was inactive. Recovered recent Android HTTP entries from adb logcat for PID set ${recovered.pids.join(', ')}.`,
  );
  return mergeNetworkScans(recoveryScan, scan, input.maxEntries);
}

const UNREDACTABLE_WINDOW_NOTE =
  'Skipped the Android app-log windows because the scan was disabled: the configured redaction pattern could not compile. Fix the pattern to scan logs.';

async function runOptionalRecoveryCommand(
  host: PlatformRuntimeHost,
  request: HostCommandRequest,
  signal: AbortSignal,
): Promise<HostCommandResult | undefined> {
  signal.throwIfAborted();
  try {
    const result = await host.commands.run(request, signal);
    signal.throwIfAborted();
    return result;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

async function recoveryContext(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: NetworkDumpInput,
  signal: AbortSignal,
): Promise<RecoveryContext | undefined> {
  if (!input.appBundleId) return undefined;
  if (input.appLogSnapshot?.state === undefined) return undefined;
  if (input.appLogSnapshot.state !== 'active') return { reason: 'inactive' };
  const marker = await host.appLogs.readProcessMarker(input);
  const trackedPid = trackedAndroidPid(marker);
  if (!trackedPid) return undefined;
  const currentPid = await resolveAndroidPid(host, device.id, input.appBundleId, signal);
  if (!currentPid || currentPid === trackedPid) return undefined;
  return { reason: 'stale-active', trackedPid };
}

function trackedAndroidPid(
  marker: Awaited<ReturnType<PlatformRuntimeHost['appLogs']['readProcessMarker']>>,
): string | undefined {
  if (marker.status !== 'decoded') return undefined;
  return /(?:^|\s)--pid\s+(\d+)(?:\s|$)/.exec(marker.marker.command)?.[1];
}

async function recoverPackageTraffic(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  appBundleId: string,
  patterns: readonly RegExp[] | undefined,
  signal: AbortSignal,
): Promise<{ text: string; pids: readonly string[] } | undefined> {
  const currentPid = await resolveAndroidPid(host, device.id, appBundleId, signal);
  const result = await runOptionalRecoveryCommand(
    host,
    {
      executable: 'adb',
      args: ['-s', device.id, 'logcat', '-d', '-v', 'time', '-t', '4000'],
      allowFailure: true,
      timeoutMs: 3_000,
    },
    signal,
  );
  if (!result) return undefined;
  if (result.exitCode !== 0 || !result.stdout.trim()) return undefined;
  const pids = collectPackagePids(result.stdout, appBundleId, currentPid);
  if (pids.length === 0) return undefined;
  const text = scopedLogcatText(result.stdout, new Set(pids), appBundleId);
  // History is redacted as the live app log is redacted: each complete line with its newline,
  // then the final fragment. A pattern that consumes a line terminator meets the same complete
  // lines and fragment here as it meets in the live log.
  const redacted =
    patterns && patterns.length > 0 ? redactCompleteAppLogText(text, patterns) : text;
  return redacted.trim() ? { text: redacted, pids } : undefined;
}

/**
 * The in-scope logcat lines, each complete line keeping its terminator: the split's last segment
 * is the unterminated fragment, kept as itself, so rule matching sees the same complete lines and
 * fragment the live log's sink would present.
 */
function scopedLogcatText(
  stdout: string,
  pidSet: ReadonlySet<string>,
  appBundleId: string,
): string {
  const segments = stdout.split('\n');
  const fragment = segments.pop() ?? '';
  const inScope = (line: string) => {
    if (!line.trim()) return false;
    if (line.includes(appBundleId)) return true;
    const pid = /\(\s*(\d+)\)\s*:/.exec(line)?.[1];
    return Boolean(pid && pidSet.has(pid));
  };
  const kept = segments.filter(inScope).map((line) => `${line}\n`);
  if (inScope(fragment)) kept.push(fragment);
  return kept.join('');
}

async function resolveAndroidPid(
  host: PlatformRuntimeHost,
  deviceId: string,
  appBundleId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const result = await runOptionalRecoveryCommand(
    host,
    {
      executable: 'adb',
      args: deviceShellArgv('adb', 'shell', ['pidof', appBundleId], ['-s', deviceId]),
      allowFailure: true,
    },
    signal,
  );
  if (!result) return undefined;
  const pid = result.stdout.trim().split(/\s+/)[0];
  return pid && /^\d+$/.test(pid) ? pid : undefined;
}

function collectPackagePids(
  text: string,
  appBundleId: string,
  currentPid: string | undefined,
): readonly string[] {
  const pids = new Set<string>(currentPid ? [currentPid] : []);
  const packagePattern = appBundleId.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const patterns = [
    new RegExp(`\\bStart proc\\s+(\\d+):${packagePattern}(?:\\b|/)`, 'i'),
    new RegExp(`\\b(\\d+):${packagePattern}(?:\\b|/)`, 'i'),
    new RegExp(`${packagePattern}.*?\\bpid\\s*[=:]?\\s*(\\d+)\\b`, 'i'),
    new RegExp(`\\bpid\\s*[=:]?\\s*(\\d+)\\b.*${packagePattern}`, 'i'),
  ];
  for (const line of text.split('\n')) {
    if (!line.includes(appBundleId)) continue;
    for (const pattern of patterns) {
      const pid = pattern.exec(line)?.[1];
      if (pid && /^\d+$/.test(pid)) pids.add(pid);
    }
  }
  return Object.freeze([...pids]);
}
