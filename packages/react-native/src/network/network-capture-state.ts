import fs from 'node:fs';
import path from 'node:path';
import {
  resolveSessionNetworkCaptureDataPath,
  resolveSessionNetworkCapturePath,
} from '@agent-device/daemon-contracts/session-artifact-paths';
import {
  parseSessionNetworkCaptureControl,
  parseSessionNetworkCaptureData,
  type SessionNetworkCaptureControl,
  type SessionNetworkCaptureData,
} from '@agent-device/contracts/session-network-capture';

/** The files of one session's capture, in the daemon session's state dir. */
export type NetworkCapturePaths = { control: string; data: string; log: string };

export function networkCapturePaths(sessionStateDir: string): NetworkCapturePaths {
  return {
    control: resolveSessionNetworkCapturePath(sessionStateDir),
    data: resolveSessionNetworkCaptureDataPath(sessionStateDir),
    // Written only when the worker fails, beside its records.
    log: path.join(sessionStateDir, 'network-capture.log'),
  };
}

export function readNetworkCaptureControl(
  paths: NetworkCapturePaths,
): SessionNetworkCaptureControl | undefined {
  const raw = readOptionalFile(paths.control);
  return raw === undefined ? undefined : parseSessionNetworkCaptureControl(raw);
}

export function readNetworkCaptureData(
  paths: NetworkCapturePaths,
): SessionNetworkCaptureData | undefined {
  const raw = readOptionalFile(paths.data);
  return raw === undefined ? undefined : parseSessionNetworkCaptureData(raw);
}

/** Replaces a record atomically, so a reader never sees a partial file. */
export function writeNetworkCaptureFile(
  filePath: string,
  record: SessionNetworkCaptureControl | SessionNetworkCaptureData,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), 'utf8');
  fs.renameSync(temporary, filePath);
}

function readOptionalFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}
