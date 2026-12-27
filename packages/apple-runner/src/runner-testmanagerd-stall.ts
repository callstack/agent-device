import fs from 'node:fs';
import path from 'node:path';
import { isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import type { ReasonTable } from '@agent-device/kernel/errors';

export const RUNNER_TESTMANAGERD_REASONS = {
  // Physical iOS testmanagerd accepted the connection and stopped replying to control session initiation.
  controlSessionStalled: { reason: 'testmanagerd_control_session_stalled' },
} as const satisfies ReasonTable<'apple runner'>;

export const RUNNER_TESTMANAGERD_CONTROL_SESSION_STALLED_HINT =
  'Physical iOS device testmanagerd accepted the connection but stopped replying to control session initiation. Reboot the physical iOS device and retry.';

const MAX_XCRESULT_BUNDLES_TO_SCAN = 8;
const MAX_TESTMANAGERD_LOG_BYTES = 64 * 1024;
const LAUNCH_MTIME_SKEW_MS = 5_000;

export type TestmanagerdControlSessionStallResult =
  | Readonly<{ stalled: false }>
  | Readonly<{ stalled: true; testmanagerdLogPath: string }>;

/**
 * Positive-evidence check on an xcodebuild `testmanagerd.log` from a timed-out physical iOS
 * launch: `testmanagerd` accepted the CoreDevice connection and received `Initiating control
 * session` without ever sending `Got reply to control session`.
 */
export function isTestmanagerdControlSessionStallLog(logText: string): boolean {
  return (
    logText.includes('Successfully connected to testmanagerd') &&
    logText.includes('Initiating control session') &&
    !logText.includes('Got reply to control session')
  );
}

/**
 * Inspects the active launch's `.xcresult` diagnostics for a physical Apple device to see whether
 * on-device `testmanagerd` stopped answering control-session initiation. Never touches simulators
 * or macOS hosts, and ignores `.xcresult` bundles older than this launch's timestamp.
 */
export function readPhysicalTestmanagerdControlSessionStall(params: {
  device: Pick<DeviceInfo, 'id' | 'kind' | 'platform' | 'target' | 'appleOs'>;
  derivedPath?: string;
  launchedAtMs?: number;
}): TestmanagerdControlSessionStallResult {
  const { device, derivedPath, launchedAtMs } = params;
  if (!derivedPath || device.kind !== 'device' || isMacOs(device)) {
    return { stalled: false };
  }
  const testLogsDir = path.join(derivedPath, 'Logs', 'Test');
  const candidates = listRecentXcresultBundles(testLogsDir, launchedAtMs);
  const deviceSuffix = `_${device.id.toLowerCase()}`;
  for (const bundlePath of candidates) {
    const diagnosticsDir = path.join(bundlePath, 'Staging', '1_Test', 'Diagnostics');
    const logPath = findDeviceTestmanagerdLog(diagnosticsDir, deviceSuffix);
    if (!logPath) continue;
    const text = readBoundedUtf8(logPath, MAX_TESTMANAGERD_LOG_BYTES);
    if (text && isTestmanagerdControlSessionStallLog(text)) {
      return { stalled: true, testmanagerdLogPath: logPath };
    }
    // Found the newest bundle for this device and it does not show a control-session stall.
    return { stalled: false };
  }
  return { stalled: false };
}

function listRecentXcresultBundles(testLogsDir: string, launchedAtMs?: number): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(testLogsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const minMtimeMs = launchedAtMs === undefined ? 0 : launchedAtMs - LAUNCH_MTIME_SKEW_MS;
  const bundles: Array<{ fullPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith('.xcresult')) continue;
    const fullPath = path.join(testLogsDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs < minMtimeMs) continue;
      bundles.push({ fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  bundles.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return bundles.slice(0, MAX_XCRESULT_BUNDLES_TO_SCAN).map((item) => item.fullPath);
}

function findDeviceTestmanagerdLog(
  diagnosticsDir: string,
  lowerDeviceSuffix: string,
): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(diagnosticsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.toLowerCase().endsWith(lowerDeviceSuffix)) continue;
    const logPath = path.join(diagnosticsDir, entry.name, 'testmanagerd.log');
    if (fs.existsSync(logPath)) return logPath;
  }
  return undefined;
}

function readBoundedUtf8(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const bytesToRead = Math.min(stat.size, maxBytes);
    if (bytesToRead <= 0) return undefined;
    const buffer = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}
