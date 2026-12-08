import fs from 'node:fs';
import path from 'node:path';
import { publishFileSync } from '@agent-device/host-kit/file';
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
export type NetworkCapturePaths = {
  control: string;
  data: string;
  log: string;
  daemonInfo: string;
};

export function networkCapturePaths(sessionStateDir: string): NetworkCapturePaths {
  return {
    control: resolveSessionNetworkCapturePath(sessionStateDir),
    data: resolveSessionNetworkCaptureDataPath(sessionStateDir),
    // Written only when the worker fails, beside its records.
    log: path.join(sessionStateDir, 'network-capture.log'),
    // Session dirs sit in `<state dir>/sessions/`, beside the daemon's own record.
    daemonInfo: path.join(sessionStateDir, '..', '..', 'daemon.json'),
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

/**
 * Replaces a record atomically, so a reader never sees a partial file. Captured headers and bodies
 * are readable only by the user who runs the capture.
 */
export function writeNetworkCaptureFile(
  filePath: string,
  record: SessionNetworkCaptureControl | SessionNetworkCaptureData,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  publishFileSync({
    destination: filePath,
    contents: JSON.stringify(record),
    mode: 0o600,
    exactMode: true,
  });
}

function readOptionalFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}
