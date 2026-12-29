import fs from 'node:fs';
import path from 'node:path';
import { isHandheldAppleDevice, type DeviceInfo } from '@agent-device/kernel/device';
import { readRunnerLogTail } from './runner-io.ts';

const MAX_TESTMANAGERD_LOG_BYTES = 64 * 1024;
const LAUNCH_MTIME_SKEW_MS = 5_000;

export type PhysicalTestmanagerdLogRead = Readonly<{ logPath: string; text: string }>;

/**
 * Reads the newest in-launch `testmanagerd.log` from `.xcresult` diagnostics on a physical
 * iPhone or iPad after a connect timeout.
 */
export function readPhysicalTestmanagerdLog(params: {
  device: Pick<DeviceInfo, 'id' | 'kind' | 'platform' | 'target' | 'appleOs'>;
  derivedPath?: string;
  launchedAtMs?: number;
}): PhysicalTestmanagerdLogRead | undefined {
  const { device, derivedPath, launchedAtMs } = params;
  if (!derivedPath || launchedAtMs === undefined || device.kind !== 'device') return undefined;
  if (!isHandheldAppleDevice(device)) return undefined;
  const minMtimeMs = launchedAtMs - LAUNCH_MTIME_SKEW_MS;
  const deviceSuffix = `_${device.id.toLowerCase()}`;
  let newest: { logPath: string; mtimeMs: number } | undefined;
  for (const rel of fs.globSync(
    'Logs/Test/*.xcresult/Staging/1_Test/Diagnostics/*/testmanagerd.log',
    {
      cwd: derivedPath,
    },
  )) {
    const logPath = path.join(derivedPath, rel);
    if (!path.basename(path.dirname(logPath)).toLowerCase().endsWith(deviceSuffix)) continue;
    try {
      const stat = fs.statSync(logPath);
      if (
        stat.isFile() &&
        stat.mtimeMs >= minMtimeMs &&
        (!newest || stat.mtimeMs > newest.mtimeMs)
      ) {
        newest = { logPath, mtimeMs: stat.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  if (!newest) return undefined;
  const text = readRunnerLogTail(
    { logPath: newest.logPath, startOffset: 0 },
    MAX_TESTMANAGERD_LOG_BYTES,
  );
  return text ? { logPath: newest.logPath, text } : undefined;
}
