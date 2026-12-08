import fs from 'node:fs';
import path from 'node:path';
import {
  parseSessionNetworkCapture,
  type SessionNetworkCapture,
} from '@agent-device/contracts/session-network-capture';

export function readNetworkCaptureRecord(capturePath: string): SessionNetworkCapture | undefined {
  try {
    return parseSessionNetworkCapture(fs.readFileSync(capturePath, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Replaces the record atomically, so a reader never sees a partial file. */
export function writeNetworkCaptureRecord(
  capturePath: string,
  record: SessionNetworkCapture,
): void {
  fs.mkdirSync(path.dirname(capturePath), { recursive: true });
  const temporary = `${capturePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), 'utf8');
  fs.renameSync(temporary, capturePath);
}

/** Where the worker writes its own failures; beside the record, removed with the session dir. */
export function networkCaptureLogPath(capturePath: string): string {
  return capturePath.replace(/\.json$/, '.log');
}
