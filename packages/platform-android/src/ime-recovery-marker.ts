import path from 'node:path';
import { normalizeError } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { requireAndroidAdbHost } from './adb-host.ts';

// Durable test-IME files in the daemon state dir: pending-recovery markers and flush records.
// Device-scoped pending-recovery markers, one file per switched device, in the daemon state dir.
// The marker is separate from IME mechanics so startup can establish evidence before it loads the
// Android implementation or probes adb.
const PENDING_RECOVERY_DIR = 'android-test-ime-pending';
const MARKER_VERSION = 1;

type AndroidTestImeRecoveryMarker = Readonly<{
  version: typeof MARKER_VERSION;
  serial: string;
}>;

function pendingRecoveryDir(stateDir: string): string {
  return path.join(stateDir, PENDING_RECOVERY_DIR);
}

function pendingRecoveryFile(stateDir: string, serial: string): string {
  return path.join(pendingRecoveryDir(stateDir), encodeURIComponent(serial));
}

export async function writeAndroidTestImeRecoveryMarker(
  stateDir: string,
  serial: string,
): Promise<boolean> {
  const files = requireAndroidAdbHost().files;
  let markerPath: string | undefined;
  let wroteMarker = false;
  try {
    const dir = pendingRecoveryDir(stateDir);
    markerPath = pendingRecoveryFile(stateDir, serial);
    await files.ensureDirectory(dir);
    // A valid marker already protects this exact device. Keep it rather than replacing it so a
    // failed activation cannot erase the only startup-recovery evidence for an existing owner.
    if ((await readAndroidTestImeRecoveryMarker(markerPath))?.serial === serial) return true;
    const marker: AndroidTestImeRecoveryMarker = { version: MARKER_VERSION, serial };
    // Sync the temp record before publish. The temp-write/rename transition means startup sees
    // either a complete validated marker or no marker at all — never a partially written serial
    // that could select an arbitrary device.
    await files.writeAtomicText(markerPath, `${JSON.stringify(marker)}\n`, 0o600);
    wroteMarker = true;
    if ((await readAndroidTestImeRecoveryMarker(markerPath))?.serial !== serial) {
      throw new Error('Android test IME marker read-back did not match the requested device.');
    }
    return true;
  } catch (error) {
    // A valid marker returned above is never replaced. If this call created an unconfirmed marker,
    // remove only that partial record; a previous valid marker is intentionally untouched.
    if (wroteMarker && markerPath) await files.remove(markerPath, { force: true }).catch(() => {});
    emitDiagnostic({
      level: 'debug',
      phase: 'android_test_ime_marker_write_failed',
      data: { stateDir, serial, error: normalizeError(error).message },
    });
    return false;
  }
}

export async function clearAndroidTestImeRecoveryMarker(
  stateDir: string,
  serial: string,
): Promise<void> {
  await requireAndroidAdbHost()
    .files.remove(pendingRecoveryFile(stateDir, serial), {
      force: true,
    })
    .catch(() => {});
}

/**
 * Reads only validated durable recovery descriptors. Startup uses this as its evidence gate before
 * dynamically loading Android IME mechanics or issuing an adb probe.
 */
export async function readAndroidTestImeRecoveryMarkers(stateDir: string): Promise<string[]> {
  const filesHost = requireAndroidAdbHost().files;
  let files: string[];
  try {
    files = await filesHost.readDirectory(pendingRecoveryDir(stateDir));
  } catch {
    return [];
  }
  const serials: string[] = [];
  for (const file of files) {
    try {
      const markerPath = path.join(pendingRecoveryDir(stateDir), file);
      const marker = await readAndroidTestImeRecoveryMarker(markerPath);
      // Reject torn/corrupt descriptors and prevent a crafted file name from selecting a different
      // serial than the durable record it is supposed to describe.
      if (marker && pendingRecoveryFile(stateDir, marker.serial) === markerPath)
        serials.push(marker.serial);
    } catch {
      // Torn/unreadable marker; ignore it.
    }
  }
  return [...new Set(serials)].sort();
}

async function readAndroidTestImeRecoveryMarker(
  markerPath: string,
): Promise<AndroidTestImeRecoveryMarker | undefined> {
  try {
    return parseAndroidTestImeRecoveryMarker(
      await requireAndroidAdbHost().files.readText(markerPath),
    );
  } catch {
    return undefined;
  }
}

function parseAndroidTestImeRecoveryMarker(raw: string): AndroidTestImeRecoveryMarker | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const marker = value as Record<string, unknown>;
    return marker.version === MARKER_VERSION &&
      typeof marker.serial === 'string' &&
      marker.serial.length > 0
      ? { version: MARKER_VERSION, serial: marker.serial }
      : undefined;
  } catch {
    return undefined;
  }
}

// Durable test-IME flush deadlines, one file per device, in the daemon state dir. The record
// outlives the daemon process, so a restarted daemon still holds `adb emu kill` until a window
// a dead process opened has passed (#3346). ime-state.ts owns the clock and the window rules.
const FLUSH_RECORD_DIR = 'android-test-ime-flush';
const RECORD_VERSION = 1;
// Released version 1 readers reject a record without these fields and then skip the kill wait.
// `confirmed: false` makes them wait without treating the restore as confirmed. This reader
// needs only the deadline, so it accepts records with or without them.
const VERSION_1_READER_FIELDS = { confirmed: false, writer: 'deadline-only' } as const;

export type AndroidTestImeFlushRecord = Readonly<{
  /** Host monotonic time (ms) after which the provider's delayed write has landed. */
  deadlineMs: number;
}>;

function flushRecordFile(stateDir: string, serial: string): string {
  return path.join(stateDir, FLUSH_RECORD_DIR, encodeURIComponent(serial));
}

export async function writeAndroidTestImeFlushRecord(
  stateDir: string,
  serial: string,
  record: AndroidTestImeFlushRecord,
): Promise<void> {
  const files = requireAndroidAdbHost().files;
  await files.ensureDirectory(path.join(stateDir, FLUSH_RECORD_DIR));
  await files.writeAtomicText(
    flushRecordFile(stateDir, serial),
    `${JSON.stringify({ version: RECORD_VERSION, serial, ...VERSION_1_READER_FIELDS, ...record })}\n`,
    0o600,
  );
}

export async function readAndroidTestImeFlushRecord(
  stateDir: string,
  serial: string,
): Promise<AndroidTestImeFlushRecord | undefined> {
  let raw: string;
  try {
    raw = await requireAndroidAdbHost().files.readText(flushRecordFile(stateDir, serial));
  } catch {
    return undefined;
  }
  return parseAndroidTestImeFlushRecord(raw, serial);
}

export async function clearAndroidTestImeFlushRecord(
  stateDir: string,
  serial: string,
): Promise<void> {
  await requireAndroidAdbHost()
    .files.remove(flushRecordFile(stateDir, serial), { force: true })
    .catch(() => {});
}

function parseAndroidTestImeFlushRecord(
  raw: string,
  serial: string,
): AndroidTestImeFlushRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return record.version === RECORD_VERSION &&
    record.serial === serial &&
    typeof record.deadlineMs === 'number' &&
    Number.isFinite(record.deadlineMs)
    ? { deadlineMs: record.deadlineMs }
    : undefined;
}
