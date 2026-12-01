import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  admitPrivateRoot,
  openVerifiedFileForRead,
  publishDurableFileSync,
} from '@agent-device/host-kit/file';
import type { DeviceInfo } from '@agent-device/kernel/device';

/**
 * The USB screen-capture source each physical iOS device opened on this Mac, learned from exact name
 * matches. macOS assigns a capture source its `uniqueID` once per device per Mac and keeps the UDID
 * mapping in a root-only file, so agent-device keeps its own copy here.
 *
 * A record is a hint: every function answers as if no record exists when the store cannot be read or
 * written, and never fails the recording that asked.
 */
const SCHEMA_VERSION = 1;
const MAX_UID_LENGTH = 128;
const MAX_RECORD_BYTES = 4_096;
const RECORD_FILE_NAME = /^[0-9a-f]{64}\.json$/;

type CaptureSourceRecord = Readonly<{
  schemaVersion: typeof SCHEMA_VERSION;
  deviceKey: string;
  captureUid: string;
  learnedAtMs: number;
}>;

/** Whether `value` can be a capture source `uniqueID` that the helper accepts as one argument. */
export function isCaptureSourceUid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_UID_LENGTH &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value)
  );
}

/** The capture source `uniqueID` recorded for `device`, or `undefined`. */
export async function recallCaptureSourceUid(device: DeviceInfo): Promise<string | undefined> {
  return await hint('recall', undefined, async () => {
    const deviceKey = await deviceKeyOf(device);
    if (!admitStore('repair')) return undefined;
    return readRecord(recordPath(deviceKey), deviceKey)?.captureUid;
  });
}

/** Records `captureUid` for `device`, replacing an earlier record. */
export async function rememberCaptureSourceUid(
  device: DeviceInfo,
  captureUid: string,
): Promise<void> {
  await hint('remember', undefined, async () => {
    if (!isCaptureSourceUid(captureUid)) return;
    const deviceKey = await deviceKeyOf(device);
    if (!admitStore('establish')) return;
    const record: CaptureSourceRecord = {
      schemaVersion: SCHEMA_VERSION,
      deviceKey,
      captureUid,
      learnedAtMs: Date.now(),
    };
    publishDurableFileSync({
      destination: recordPath(deviceKey),
      contents: `${JSON.stringify(record)}\n`,
      mode: 0o600,
      exactMode: true,
    });
  });
}

/**
 * Removes the record of `device` when it still holds `captureUid`, and answers whether the device now
 * has no record of that source.
 */
export async function forgetCaptureSourceUid(
  device: DeviceInfo,
  captureUid: string,
): Promise<boolean> {
  return await hint('forget', false, async () => {
    const deviceKey = await deviceKeyOf(device);
    if (!admitStore('repair')) return false;
    const file = recordPath(deviceKey);
    if (readRecord(file, deviceKey)?.captureUid !== captureUid) return true;
    fs.rmSync(file, { force: true });
    return true;
  });
}

/**
 * The capture source `uniqueID` recorded for each Apple device other than `device`, by the device
 * key of that device. A store that cannot be read holds none.
 */
export async function recallOtherDeviceSources(
  device: DeviceInfo,
): Promise<ReadonlyMap<string, string>> {
  return await hint('list', new Map<string, string>(), async () => {
    const deviceKey = await deviceKeyOf(device);
    const sources = new Map<string, string>();
    if (!admitStore('repair')) return sources;
    let names: string[];
    try {
      names = fs.readdirSync(storeRoot());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return sources;
      throw error;
    }
    for (const name of names) {
      if (!RECORD_FILE_NAME.test(name)) continue;
      const record = readRecordOrNone(path.join(storeRoot(), name));
      if (!record || record.deviceKey === deviceKey) continue;
      if (name !== recordFileName(record.deviceKey)) continue;
      sources.set(record.deviceKey, record.captureUid);
    }
    return sources;
  });
}

/** The key the store files the record of `device` under. */
export async function captureSourceDeviceKey(device: DeviceInfo): Promise<string> {
  return await deviceKeyOf(device);
}

async function hint<T>(operation: string, fallback: T, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_usb_capture_source_store_failed',
      data: { operation, error: error instanceof Error ? error.message : String(error) },
    });
    return fallback;
  }
}

async function deviceKeyOf(device: DeviceInfo): Promise<string> {
  const { canonicalLocalDeviceKey } = await import('@agent-device/daemon-contracts/device-claims');
  return canonicalLocalDeviceKey(device);
}

function storeRoot(): string {
  return path.join(os.homedir(), '.agent-device', 'ios-usb-capture-sources');
}

/** Admits the store directory as this user's own, at 0700. A refused directory holds no record. */
function admitStore(mode: 'repair' | 'establish'): boolean {
  const admission = admitPrivateRoot({ rootPath: storeRoot(), mode });
  if (admission.status === 'admitted') return true;
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_usb_capture_source_store_refused',
    data: { component: admission.component, exposure: admission.exposure },
  });
  return false;
}

function recordFileName(deviceKey: string): string {
  return `${crypto.createHash('sha256').update(deviceKey).digest('hex')}.json`;
}

function recordPath(deviceKey: string): string {
  return path.join(storeRoot(), recordFileName(deviceKey));
}

/** One unreadable record does not hide the others. */
function readRecordOrNone(file: string): CaptureSourceRecord | undefined {
  try {
    return readRecord(file);
  } catch {
    return undefined;
  }
}

/**
 * Reads one record without following a link. A missing, oversized or malformed file holds none, and
 * so does a file that another user owns or can write: a store directory that was once open to others
 * can still hold files they planted, and admitting the directory does not remove them.
 */
function readRecord(file: string, deviceKey?: string): CaptureSourceRecord | undefined {
  const descriptor = openVerifiedFileForRead(file);
  if (descriptor === undefined) return undefined;
  let text: string;
  try {
    const stats = fs.fstatSync(descriptor);
    if (!isOwnPrivateFile(stats) || stats.size > MAX_RECORD_BYTES) return undefined;
    text = fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const record = asRecord(value);
  if (!record || (deviceKey !== undefined && record.deviceKey !== deviceKey)) return undefined;
  return record;
}

function isOwnPrivateFile(stats: fs.Stats): boolean {
  const uid = process.getuid?.();
  return (uid === undefined || stats.uid === uid) && (stats.mode & 0o022) === 0;
}

function asRecord(value: unknown): CaptureSourceRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { schemaVersion, deviceKey, captureUid, learnedAtMs } = value as Record<string, unknown>;
  if (schemaVersion !== SCHEMA_VERSION) return undefined;
  if (typeof deviceKey !== 'string' || deviceKey.length === 0) return undefined;
  if (!isCaptureSourceUid(captureUid)) return undefined;
  if (typeof learnedAtMs !== 'number' || !Number.isFinite(learnedAtMs)) return undefined;
  return { schemaVersion, deviceKey, captureUid, learnedAtMs };
}
