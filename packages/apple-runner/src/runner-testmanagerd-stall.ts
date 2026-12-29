import fs from 'node:fs';
import path from 'node:path';
import { isMacOs, resolveDeviceAppleOs, type DeviceInfo } from '@agent-device/kernel/device';

const MAX_XCRESULT_BUNDLES_TO_SCAN = 8;
const MAX_TESTMANAGERD_LOG_BYTES = 64 * 1024;
const LAUNCH_MTIME_SKEW_MS = 5_000;

export type PhysicalTestmanagerdLogRead = Readonly<{ logPath: string; text: string }>;

/**
 * Reads the active launch's `testmanagerd.log` from `.xcresult` diagnostics on a physical
 * iOS/iPadOS device after a connect timeout. Never touches simulators, macOS/tvOS/visionOS, or
 * bundles/logs older than the launch timestamp.
 */
export function readPhysicalTestmanagerdLog(params: {
  device: Pick<DeviceInfo, 'id' | 'kind' | 'platform' | 'target' | 'appleOs'>;
  derivedPath?: string;
  launchedAtMs?: number;
}): PhysicalTestmanagerdLogRead | undefined {
  const { device, derivedPath, launchedAtMs } = params;
  if (!derivedPath || launchedAtMs === undefined || device.kind !== 'device' || isMacOs(device)) {
    return undefined;
  }
  const appleOs = resolveDeviceAppleOs(device);
  if (appleOs !== 'ios' && appleOs !== 'ipados') return undefined;
  const minMtimeMs = launchedAtMs - LAUNCH_MTIME_SKEW_MS;
  const deviceSuffix = `_${device.id.toLowerCase()}`;
  for (const bundlePath of listRecentXcresultBundles(
    path.join(derivedPath, 'Logs', 'Test'),
    minMtimeMs,
  )) {
    const logPath = findDeviceTestmanagerdLog(
      path.join(bundlePath, 'Staging', '1_Test', 'Diagnostics'),
      deviceSuffix,
      minMtimeMs,
    );
    if (!logPath) continue;
    const text = readBoundedUtf8(logPath, MAX_TESTMANAGERD_LOG_BYTES);
    return text ? { logPath, text } : undefined;
  }
  return undefined;
}

function listRecentXcresultBundles(testLogsDir: string, minMtimeMs: number): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(testLogsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const bundles: Array<{ fullPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith('.xcresult')) continue;
    const fullPath = path.join(testLogsDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs >= minMtimeMs) bundles.push({ fullPath, mtimeMs: stat.mtimeMs });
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
  minMtimeMs: number,
): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(diagnosticsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.toLowerCase().endsWith(lowerDeviceSuffix)) continue;
    const logPath = path.join(diagnosticsDir, entry.name, 'testmanagerd.log');
    try {
      const stat = fs.statSync(logPath);
      if (stat.isFile() && stat.mtimeMs >= minMtimeMs) return logPath;
    } catch {
      continue;
    }
  }
  return undefined;
}

function readBoundedUtf8(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const bytesToRead = Math.min(fs.fstatSync(fd).size, maxBytes);
    if (bytesToRead <= 0) return undefined;
    const buffer = Buffer.alloc(bytesToRead);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, bytesToRead, 0)).toString('utf8');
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
