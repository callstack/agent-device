import {
  isCanonicalPackageName,
  isCloudPlatform,
  type CloudPlatform,
} from '@agent-device/contracts/hosted-attachment';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  acquireProcessLock,
  lstatIfPresent,
  openVerifiedFileForRead,
  publishFileSync,
  tryAcquireProcessLock,
  withProcessLock,
} from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { AppError, CLOUD_ATTACHMENT_REASONS, type ReasonTable } from '@agent-device/kernel/errors';
import {
  observeRemoteConnectionState,
  readRemoteConnectionState,
  type CloudSessionBinding,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { asCloudRecord } from '../cloud-response.ts';
import type { CloudReadinessReceipt, CloudSessionRequest } from './cloud-session-api.ts';
import { cloudReceiptDevice } from './cloud-session-labels.ts';
import { readCloudCharge, type CloudCharge } from './cloud-session-charge.ts';
import { toReceiptTimings } from './connect-timings.ts';
import { parseCloudAttachment, type CloudAttachment } from './cloud-attachment-schema.ts';

export const CLOUD_CONNECTION_REASONS = {
  // A cloud credential directory or file is unsafe to reuse.
  credentialStoreUnsafe: { reason: 'cloud_credential_store_unsafe' },
  // The saved cloud connection record does not have a valid format.
  recordMalformed: { reason: 'cloud_connection_record_malformed' },
  // The current credential does not match the account that started the allocation.
  credentialMismatch: { reason: 'cloud_connection_credential_mismatch' },
  // The cloud cannot confirm the allocation for this record and credential.
  allocationUnconfirmed: { reason: 'cloud_connection_allocation_unconfirmed' },
  // The saved cloud connection record cannot be read safely.
  recordUnreadable: { reason: 'cloud_connection_record_unreadable' },
  // The saved cloud connection belongs to another named session.
  sessionMismatch: { reason: 'cloud_connection_session_mismatch' },
  // A pending cloud request must finish or end before its options change.
  pendingConflict: { reason: 'cloud_connect_pending_conflict' },
  // A connection operation is in progress for the session.
  busy: { reason: 'connection_busy', commands: ['connect', 'disconnect'] },
  // The named session is owned by a cloud connection.
  ownsSession: { reason: 'cloud_connection_owns_session' },
  // The named cloud connection changed before the operation could complete.
  changed: { reason: 'cloud_connection_changed' },
  // The cloud did not confirm that the session an unfinished connect left has ended.
  rollbackFailed: { reason: 'cloud_connect_rollback_failed' },
  // The cloud returned a different session ID for the same request.
  idChanged: { reason: 'cloud_session_id_changed' },
  // A direct and a hosted connection cannot replace each other under one session name.
  kindConflict: { reason: 'connection_kind_conflict', commands: ['connect'] },
} as const satisfies ReasonTable<'cloud sessions'>;

export type ConnectionLocation = { stateDir: string; session: string };

export type CloudConnectionRecord = {
  session: string;
  generation: string;
  phase: 'pending' | 'committed' | 'closing';
  origin: string;
  fingerprint?: string;
  accountBinding?: string;
  accepts?: CloudSessionRequest['accepts'];
  id?: string;
  deadlineAt?: string;
  hostedLeaseId?: string;
  /** A hash of the device assignment that the plugin read at connect; a renewal must keep it. */
  assignment?: string;
  /**
   * A renewal of the plugin attachment is in progress: no command runs until the attachment with
   * this revision is saved and bound, or a later connect renews it again.
   */
  attachmentRefresh?: { revision: number; issued?: true };
  /** No outstanding create can race a broker lookup for this closing generation. */
  createSettled?: true;
  brokerReleased?: true;
  /** The proxy front confirmed release or absence of this generation's lease. */
  leaseReleased?: true;
  /**
   * The generation never committed and the connect that started it is ending it. The record stays
   * until a later `disconnect` or `connect` confirms the cleanup; no command uses its state.
   */
  rollback?: true;
  /** The device that answered the readiness check. */
  target?: { platform: CloudPlatform; id: string };
  /** The committed readiness observation, kept until the hosted broker answers for good. */
  receipt?: CloudReadinessReceipt;
  /** The charge the broker returned with its confirmed release. */
  charge?: CloudCharge;
};

// Larger than any record or attachment the client writes; a larger file is read as invalid.
const MAX_CLOUD_FILE_BYTES = 256 * 1024;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function cloudConnectionDir({ stateDir, session }: ConnectionLocation): string {
  return path.join(stateDir, 'cloud-connections', hash(session));
}

const CONNECTION_LOCK_TIMEOUT_MS = 180_000;

export async function withConnectionLock<T>(
  stateDir: string,
  session: string,
  task: () => Promise<T>,
  onContention?: () => void,
  wait?: { timeoutMs: number; signal: AbortSignal; mapError: (error: unknown) => unknown },
): Promise<T> {
  return await withProcessLock({
    acquire: () =>
      acquireProcessLock({
        ...connectionLockOptions({ stateDir, session }),
        timeoutMs: Math.min(CONNECTION_LOCK_TIMEOUT_MS, wait?.timeoutMs ?? Infinity),
        signal: wait?.signal,
        onContention,
      }).catch((error: unknown) => {
        throw wait ? wait.mapError(error) : error;
      }),
    task,
  });
}

export async function tryWithConnectionLock(
  location: ConnectionLocation,
  task: () => Promise<void> | void,
): Promise<void> {
  const lock = tryAcquireProcessLock(connectionLockOptions(location));
  if (lock.status !== 'acquired') return;
  await withProcessLock({
    acquire: async () => lock.acquisition.release,
    task: async () => await task(),
  });
}

export function refuseContendedConnection(
  location: ConnectionLocation,
  command: 'connect' | 'disconnect',
  claimedConnection?: RemoteConnectionState | null,
): void {
  const record = readCloudConnection(location);
  const allocating = record?.phase === 'pending';
  if (!allocating && (record || claimedConnection || readRemoteConnectionState(location))) return;
  const reason = allocating
    ? cloudAllocationContentionReason(command)
    : CLOUD_CONNECTION_REASONS.busy.reason;
  throw new AppError('COMMAND_FAILED', 'A connection operation is in progress for this session.', {
    reason,
    retriable: true,
    hint: `Retry ${command} after the other connection operation finishes.`,
  });
}

function cloudAllocationContentionReason(command: 'connect' | 'disconnect') {
  return command === 'connect'
    ? CLOUD_CONNECTION_REASONS.pendingConflict.reason
    : CLOUD_CONNECTION_REASONS.ownsSession.reason;
}

function connectionLockOptions({ stateDir, session }: ConnectionLocation) {
  return {
    lockDirPath: path.join(stateDir, `connection-${hash(session)}.lock`),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
    description: 'remote connection',
  };
}

export function admitCloudCredentialDirectory(
  location: ConnectionLocation,
  create = false,
): boolean {
  if (!admitCloudStateRoot(location.stateDir)) return false;
  const directory = cloudConnectionDir(location);
  const cloud = path.dirname(directory);
  for (const entry of [cloud, directory]) {
    const status = readCloudDirectory(entry, create);
    if (!status) return false;
    assertOwnedEntry(status, status.isDirectory(), entry === directory ? 0o077 : 0o022);
  }
  return true;
}

function readCloudDirectory(entry: string, create: boolean): fs.Stats | undefined {
  const existing = lstatIfPresent(entry);
  if (existing || !create) return existing;
  try {
    fs.mkdirSync(entry, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return lstatIfPresent(entry);
}

function admitCloudStateRoot(stateDir: string): boolean {
  let status;
  try {
    status = fs.statSync(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  assertOwnedEntry(status, status.isDirectory(), 0o022);
  return true;
}

function assertOwnedEntry(status: fs.Stats, correctKind: boolean, exposure: number): void {
  if (!correctKind || !isOwnedEntry(status, exposure)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason);
  }
}

function isOwnedEntry(status: fs.Stats, exposure: number): boolean {
  const uid = process.geteuid?.();
  return uid === undefined || (status.uid === uid && (status.mode & exposure) === 0);
}

function pendingConnectPath(location: ConnectionLocation, generation: string): string {
  return path.join(cloudConnectionDir(location), `pending-${hash(generation)}`);
}

/** Only one process can unlink the generation's file: connect to publish, or disconnect to cancel. */
export function takePendingConnect(location: ConnectionLocation, generation: string): boolean {
  try {
    fs.unlinkSync(pendingConnectPath(location, generation));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Starts before the pending record becomes visible. The final unlink decides even before a poll. */
export function watchPendingConnect(
  location: ConnectionLocation,
  generation: string,
  cancel: () => void,
): () => boolean {
  if (!admitCloudCredentialDirectory(location, true)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason);
  }
  const file = pendingConnectPath(location, generation);
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const changed = (current: fs.Stats) => {
    if (current.nlink === 0) cancel();
  };
  fs.watchFile(file, { persistent: false, interval: 100 }, changed);
  let owned: boolean | undefined;
  return () => {
    if (owned !== undefined) return owned;
    fs.unwatchFile(file, changed);
    owned = takePendingConnect(location, generation);
    if (!owned) cancel();
    return owned;
  };
}

function recordPath(location: ConnectionLocation): string {
  return path.join(cloudConnectionDir(location), 'record.json');
}

export function readCloudCredentialJson(file: string): unknown {
  const fd = openVerifiedFileForRead(file);
  if (fd === undefined) return undefined;
  try {
    const status = fs.fstatSync(fd);
    assertOwnedEntry(status, status.isFile(), 0o077);
    if (status.size > MAX_CLOUD_FILE_BYTES)
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.recordMalformed.reason);
    return JSON.parse(fs.readFileSync(fd, 'utf8')) as unknown;
  } finally {
    fs.closeSync(fd);
  }
}

function admitPrivateCloudFile(file: string): boolean {
  const status = lstatIfPresent(file);
  if (!status) return false;
  assertOwnedEntry(status, status.isFile(), 0o077);
  return true;
}

/** Returns whether any hosted files exist and refuses files that are unsafe to remove. */
export function admitCloudConnectionFilesForForget(location: ConnectionLocation): boolean {
  if (!admitCloudCredentialDirectory(location)) return false;
  const hasRecord = admitPrivateCloudFile(recordPath(location));
  const hasAttachment = admitPrivateCloudFile(cloudAttachmentPath(location));
  return hasRecord || hasAttachment;
}

function readRecordFile(file: string): CloudConnectionRecord | undefined {
  if (!admitPrivateCloudFile(file)) return undefined;
  const value = readCloudCredentialJson(file);
  if (value === undefined) return undefined;
  const record = asCloudRecord(value);
  if (!isCloudConnectionRecord(record)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.recordMalformed.reason);
  }
  normalizeReceipt(record);
  return record;
}

function isCloudConnectionRecord(
  record: Record<string, unknown> | undefined,
): record is CloudConnectionRecord {
  return (
    typeof record?.session === 'string' &&
    typeof record.generation === 'string' &&
    typeof record.origin === 'string' &&
    hasValidCloudRecordFingerprint(record) &&
    ['accountBinding', 'id', 'deadlineAt', 'hostedLeaseId', 'assignment'].every(
      (field) => record[field] === undefined || typeof record[field] === 'string',
    ) &&
    hasValidRefreshMarker(record.attachmentRefresh) &&
    ['createSettled', 'brokerReleased', 'leaseReleased', 'rollback'].every(
      (field) => record[field] === undefined || record[field] === true,
    ) &&
    hasValidReadinessFields(record) &&
    (record.charge === undefined || readCloudCharge(record.charge, []) !== undefined) &&
    hasValidStoredAccepts(record.accepts) &&
    (record.phase === 'pending' || record.phase === 'committed' || record.phase === 'closing')
  );
}

export function readCloudConnectionQuietly(
  location: ConnectionLocation,
): CloudConnectionRecord | null {
  try {
    return readCloudConnection(location);
  } catch {
    return null;
  }
}

export function readCloudConnection(location: ConnectionLocation): CloudConnectionRecord | null {
  try {
    if (!admitCloudCredentialDirectory(location)) return null;
    const record = readRecordFile(recordPath(location));
    if (!record) return null;
    assertCloudRecordSession(location, record);
    return record;
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof SyntaxError) {
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.recordMalformed.reason);
    }
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    const ioCode =
      code === 'EACCES' || code === 'EPERM' || code === 'EIO' || code === 'ENOTDIR'
        ? code
        : undefined;
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.recordUnreadable.reason, ioCode);
  }
}

/** The session of every hosted booking on record, or the refusal for a record that names none. */
export function listCloudConnectionSessions(stateDir: string): Array<string | AppError> {
  const root = path.join(stateDir, 'cloud-connections');
  return readCloudConnectionDirectory(root).flatMap((entry): Array<string | AppError> => {
    if (entry.isFile()) return [];
    const { sessionMismatch, recordUnreadable } = CLOUD_CONNECTION_REASONS;
    try {
      const session = readRecordFile(path.join(root, entry.name, 'record.json'))?.session;
      if (session === undefined) return [];
      const named = hash(session) === entry.name;
      return [named ? session : cloudConnectionUnavailable(sessionMismatch.reason)];
    } catch (error) {
      return [
        error instanceof AppError ? error : cloudConnectionUnavailable(recordUnreadable.reason),
      ];
    }
  });
}

function hasValidRefreshMarker(marker: unknown): boolean {
  const { revision, issued } = asCloudRecord(marker) ?? {};
  return marker === undefined || (Number.isSafeInteger(revision) && (issued ?? true) === true);
}

function hasValidCloudRecordFingerprint(record: Record<string, unknown>): boolean {
  return (
    typeof record.fingerprint === 'string' ||
    (record.fingerprint === undefined &&
      record.phase === 'closing' &&
      record.brokerReleased === true &&
      typeof record.id === 'string')
  );
}

function hasValidReadinessFields(record: Record<string, unknown>): boolean {
  return (
    (record.target === undefined || isProbedTarget(record.target)) &&
    (record.receipt === undefined || isReceipt(record.receipt))
  );
}

function isReceipt(value: unknown): boolean {
  const elapsedMs = asCloudRecord(value)?.elapsedMs;
  return Number.isSafeInteger(elapsedMs) && (elapsedMs as number) >= 0;
}

/**
 * The saved receipt device and stage timings, normalized as on write. A device or timing that is
 * not usable is dropped; it never makes the record unreadable.
 */
function normalizeReceipt(record: CloudConnectionRecord): void {
  if (!record.receipt) return;
  const { device: storedDevice, timings: storedTimings, ...receipt } = record.receipt;
  const stored = asCloudRecord(storedDevice);
  const device = stored && cloudReceiptDevice(stored);
  const timings = toReceiptTimings(storedTimings);
  record.receipt = { ...receipt, ...(device ? { device } : {}), ...(timings ? { timings } : {}) };
}

function isProbedTarget(value: unknown): boolean {
  const target = asCloudRecord(value);
  return isCloudPlatform(target?.platform) && typeof target.id === 'string';
}

function hasValidStoredAccepts(accepts: unknown): boolean {
  return (
    accepts === undefined ||
    (Array.isArray(accepts) && accepts.length > 0 && accepts.every(isStoredAccept))
  );
}

function isStoredAccept(accept: unknown): boolean {
  if (accept === 'agent-device-daemon') return true;
  const entry = asCloudRecord(accept);
  return (
    entry?.kind === 'plugin' &&
    isCanonicalPackageName(entry.plugin) &&
    (entry.mode === undefined || entry.mode === 'direct')
  );
}

/** Whether a saved binding and a record describe the same booking: one generation and session ID. */
export function samePairedBooking(
  binding: Pick<CloudSessionBinding, 'generation' | 'id'> | undefined,
  record: Pick<CloudConnectionRecord, 'generation' | 'id'>,
): boolean {
  return binding?.generation === record.generation && binding.id === record.id;
}

export function assertCloudRecordSession(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
): void {
  if (record.session !== location.session) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.sessionMismatch.reason);
  }
}

export function writeCloudConnection(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
): void {
  assertCloudRecordSession(location, record);
  if (!admitCloudCredentialDirectory(location, true)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason);
  }
  publishFileSync({
    destination: recordPath(location),
    contents: JSON.stringify(record),
    mode: 0o600,
  });
}

export function removeCloudConnection(location: ConnectionLocation): void {
  if (admitCloudCredentialDirectory(location)) fs.rmSync(recordPath(location), { force: true });
}

export function prepareReleasedCloudConnection(
  location: ConnectionLocation,
  binding: CloudSessionBinding,
): CloudConnectionRecord {
  return {
    session: location.session,
    generation: binding.generation,
    phase: 'closing',
    origin: binding.baseUrl,
    id: binding.id,
    deadlineAt: binding.deadlineAt,
    brokerReleased: true,
  };
}

/**
 * The user's intent: the request without the installed plugins it offers, so a changed plugin
 * inventory alone is the same intent. A request that offers only the remote daemon keeps the hash
 * that earlier releases saved for it.
 */
export function cloudRequestFingerprint(request: CloudSessionRequest): string {
  return hash(JSON.stringify({ ...request, accepts: ['agent-device-daemon'] }));
}

function sameAccepts(
  left: CloudSessionRequest['accepts'] | undefined,
  right: CloudSessionRequest['accepts'],
): boolean {
  return left === undefined || JSON.stringify(left) === JSON.stringify(right);
}

export function prepareCloudConnection(
  session: string,
  request: CloudSessionRequest,
  origin: string,
  pending: CloudConnectionRecord | null,
): CloudConnectionRecord {
  const fingerprint = cloudRequestFingerprint(request);
  if (pending) {
    if (
      pending.phase !== 'pending' ||
      pending.origin !== origin ||
      pending.fingerprint !== fingerprint ||
      !sameAccepts(pending.accepts, request.accepts)
    ) {
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.pendingConflict.reason);
    }
    return pending;
  }
  return {
    session,
    generation: randomUUID(),
    phase: 'pending',
    origin,
    fingerprint,
    accepts: request.accepts,
  };
}

function assertCloudConnectionOwner(
  location: ConnectionLocation,
  generation: string | undefined,
): void {
  if (!generation) {
    if (readCloudConnection(location))
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.ownsSession.reason);
    return;
  }
  readCurrentCloudConnection(location, generation);
}

/**
 * The committed generation that a command may use. `staged` also admits the pending generation
 * whose candidate state `connect` wrote for its readiness check; only the connect owner and its
 * attachment daemon pass it. The pending record keeps every other command off that state.
 */
export function readCurrentCloudConnection(
  location: ConnectionLocation,
  generation: string,
  admit: 'committed' | 'staged' = 'committed',
): {
  record: CloudConnectionRecord;
  state: RemoteConnectionState;
  binding: CloudSessionBinding;
} {
  const record = readCloudConnection(location);
  // The candidate state of a connect that failed stays fenced until its cleanup is confirmed.
  if (record?.rollback && record.generation === generation) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.rollbackFailed.reason);
  }
  const state = readRemoteConnectionState(location);
  const binding = state?.cloudSession;
  if (
    !record ||
    (record.phase !== 'committed' && (admit !== 'staged' || record.phase !== 'pending')) ||
    record.brokerReleased ||
    record.generation !== generation ||
    state?.session !== location.session ||
    !binding ||
    binding.generation !== generation ||
    binding.id !== record.id ||
    // A renewal fences every command until the connect owner verifies the device. Only that owner
    // and its daemon pass, and only once the replacement is saved.
    (record.attachmentRefresh && (admit !== 'staged' || !record.attachmentRefresh.issued))
  ) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  assertCloudConnectionDeadline(location, record, binding.transport);
  return { record, state, binding };
}

function assertCloudConnectionDeadline(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  transport: CloudSessionBinding['transport'],
): void {
  if (isExpired(record)) {
    // A proxy front keeps its attachment until expiry cleanup releases its lease with the token.
    if (transport === 'agent-device-daemon' && !readProxyFrontAttachment(location)) {
      removeCloudAttachment(location);
    }
    throw cloudSessionEnded();
  }
}

export type ProxyFrontAttachment = Extract<CloudAttachment, { kind: 'agent-device-daemon' }> & {
  leasing: 'proxy-front';
};

/**
 * The saved attachment when it names a proxy front, which leases its device before commands. An
 * unreadable or invalid attachment names no proxy front: its teardown keeps the existing path.
 */
export function readProxyFrontAttachment(
  location: ConnectionLocation,
): ProxyFrontAttachment | undefined {
  try {
    if (!admitCloudCredentialDirectory(location)) return undefined;
    const attachment = parseCloudAttachment(readCloudCredentialJson(cloudAttachmentPath(location)));
    if (attachment?.kind !== 'agent-device-daemon' || attachment.leasing !== 'proxy-front') {
      return undefined;
    }
    return { ...attachment, leasing: 'proxy-front' };
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason
    ) {
      throw error;
    }
    return undefined;
  }
}

/** When a booking ends. A renewal may move the end earlier, and only the record takes the new one. */
export function bookingDeadline(
  record: Pick<CloudConnectionRecord, 'deadlineAt'>,
  binding: Pick<CloudSessionBinding, 'deadlineAt'>,
): string {
  return record.deadlineAt ?? binding.deadlineAt;
}

function isExpired(record: CloudConnectionRecord): boolean {
  return record.deadlineAt !== undefined && Date.parse(record.deadlineAt) <= Date.now();
}

/**
 * Whether the record belongs to a connect that did not finish. An earlier build closed a failed
 * connect without the marker: a proxy-front record that proposed a lease its candidate never held
 * is unfinished too. A committed record, or one whose lease the connection saw end, held its lease.
 */
export function isUnfinishedConnect(
  state: RemoteConnectionState | null,
  record: CloudConnectionRecord,
): boolean {
  if (record.phase === 'pending' || record.rollback === true) return true;
  return (
    record.phase === 'closing' &&
    record.hostedLeaseId !== undefined &&
    record.target === undefined &&
    record.receipt === undefined &&
    !state?.leaseId &&
    state?.endedLeaseId !== record.hostedLeaseId &&
    state?.cloudSession?.transport !== 'plugin' &&
    record.assignment === undefined
  );
}

function canSweepExpiredAttachment(record: CloudConnectionRecord): boolean {
  // Rollback needs the credential even after expiry to confirm a proposed or granted lease ended.
  if (record.rollback) return false;
  if (record.phase === 'pending' && record.accountBinding && record.hostedLeaseId) return false;
  return isExpired(record);
}

function canSweepSavedBooking(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
): boolean {
  const observed = observeRemoteConnectionState(location);
  if (observed.kind === 'invalid' || observed.kind === 'unknown') return false;
  const state = observed.kind === 'valid' ? observed.state : null;
  if (state && !samePairedBooking(state.cloudSession, record)) return false;
  return record.phase !== 'closing' || !isUnfinishedConnect(state, record);
}

export type ExpiredBookingAdmission = { mayUseSavedCredentials: boolean };

/**
 * Clears what expired bookings left in the state directory. Only a booking that `admits` accepts
 * is touched, so a caller never tears down a booking that another identity made.
 */
export async function cleanExpiredCloudAttachments(
  stateDir: string,
  admits: (record: CloudConnectionRecord) => ExpiredBookingAdmission | null,
  /** Answers whether the daemon left nothing. Otherwise a later sweep removes the attachment. */
  retireExpiredDaemon: (location: ConnectionLocation, generation: string) => Promise<boolean>,
  releaseExpiredProxyFront: (
    location: ConnectionLocation,
    attachment: ProxyFrontAttachment,
  ) => Promise<void>,
): Promise<void> {
  const root = path.join(stateDir, 'cloud-connections');
  const status = lstatIfPresent(root);
  if (
    !status ||
    !admitCloudStateRoot(stateDir) ||
    !status.isDirectory() ||
    !isOwnedEntry(status, 0o022)
  )
    return;
  for (const entry of readCloudConnectionDirectory(root)) {
    if (!entry.isDirectory()) continue;
    const location = readExpiredAttachmentLocation(stateDir, path.join(root, entry.name));
    if (!location) continue;
    await tryWithConnectionLock(location, async () => {
      let current: CloudConnectionRecord | null;
      let admission: ExpiredBookingAdmission | null;
      let kind: unknown;
      let proxyFront: ProxyFrontAttachment | undefined;
      try {
        current = readCloudConnection(location);
        if (!current || !canSweepExpiredAttachment(current)) return;
        admission = admits(current);
        if (!admission) return;
        if (!canSweepSavedBooking(location, current)) return;
        kind = readExpiredAttachmentKind(location);
        proxyFront =
          kind === 'agent-device-daemon' ? readProxyFrontAttachment(location) : undefined;
      } catch {
        return;
      }
      if (!admission.mayUseSavedCredentials) {
        removeCloudAttachment(location);
        return;
      }
      if (proxyFront && current.phase !== 'pending') {
        await releaseExpiredProxyFront(location, proxyFront).catch(() => undefined);
        removeCloudAttachment(location);
      } else if (current.phase === 'pending' || kind === 'agent-device-daemon') {
        removeCloudAttachment(location);
      } else {
        const gone = await retireExpiredDaemon(location, current.generation).catch(() => false);
        if (gone) removeCloudAttachment(location);
      }
    });
  }
}

function readExpiredAttachmentKind(location: ConnectionLocation): unknown {
  try {
    return asCloudRecord(readCloudCredentialJson(cloudAttachmentPath(location)))?.kind;
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason
    ) {
      throw error;
    }
    return undefined;
  }
}

function readCloudConnectionDirectory(root: string): fs.Dirent[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function readExpiredAttachmentLocation(
  stateDir: string,
  dir: string,
): ConnectionLocation | undefined {
  const status = lstatIfPresent(dir);
  if (!status?.isDirectory() || !isOwnedEntry(status, 0o077)) return undefined;
  let record: CloudConnectionRecord | undefined;
  try {
    record = readRecordFile(path.join(dir, 'record.json'));
  } catch {
    return undefined;
  }
  if (
    typeof record?.session !== 'string' ||
    !canSweepExpiredAttachment(record) ||
    (!record.hostedLeaseId && !lstatIfPresent(path.join(dir, 'attachment.json')))
  )
    return undefined;
  const location = { stateDir, session: record.session };
  return cloudConnectionDir(location) === dir ? location : undefined;
}

export function cloudAttachmentPath(location: ConnectionLocation): string {
  return path.join(cloudConnectionDir(location), 'attachment.json');
}

export function removeCloudAttachment(location: ConnectionLocation): void {
  if (admitCloudCredentialDirectory(location))
    fs.rmSync(cloudAttachmentPath(location), { force: true });
}

export async function withCloudConnectionOwner<T>(
  location: ConnectionLocation,
  generation: string | undefined,
  task: () => Promise<T> | T,
): Promise<T> {
  return await withConnectionLock(
    location.stateDir,
    location.session,
    async () => {
      assertCloudConnectionOwner(location, generation);
      return await task();
    },
    generation === undefined ? () => assertCloudConnectionOwner(location, undefined) : undefined,
  );
}

/** The booking deadline passed or the cloud service ended the session. */
export function cloudSessionEnded(): AppError {
  return new AppError('COMMAND_FAILED', 'The cloud session has ended.', {
    reason: CLOUD_ATTACHMENT_REASONS.sessionEnded.reason,
    hint: 'Run agent-device disconnect in this session to clear it, then connect again to book a new session.',
  });
}

export function cloudConnectionUnavailable(
  reason: (typeof CLOUD_CONNECTION_REASONS)[keyof typeof CLOUD_CONNECTION_REASONS]['reason'],
  recordReadCode?: 'EACCES' | 'EPERM' | 'EIO' | 'ENOTDIR',
): AppError {
  return new AppError('COMMAND_FAILED', 'The cloud connection cannot serve this command.', {
    reason,
    ...(recordReadCode ? { recordReadCode } : {}),
    hint: cloudConnectionRecoveryHint(reason),
  });
}

export const CLOUD_CONNECTION_FORGET_HINT =
  'To clear local state only, run agent-device disconnect --forget --session <name>. The rental may continue until its deadline.';

/** How a caller whose credential forget refuses still clears local state. */
export const CLOUD_CONNECTION_DROP_CREDENTIAL_HINT =
  'If forget refuses your credential, unset AGENT_DEVICE_CLOUD_API_KEY and retry disconnect --forget. If a stored login still blocks it, revoking that login ends devices booked with it. Run agent-device auth logout with the same --state-dir, then run disconnect --forget again.';

function cloudConnectionRecoveryHint(
  reason: Parameters<typeof cloudConnectionUnavailable>[0],
): string {
  switch (reason) {
    case CLOUD_CONNECTION_REASONS.recordMalformed.reason:
    case CLOUD_CONNECTION_REASONS.recordUnreadable.reason:
      return `Verify the allocation with the hosted broker under the original account and end any active session there. ${CLOUD_CONNECTION_FORGET_HINT} ${CLOUD_CONNECTION_DROP_CREDENTIAL_HINT}`;
    case CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason:
      return 'Verify the allocation with the hosted broker under the original account. End any active session there before repairing the local record or credential store.';
    case CLOUD_CONNECTION_REASONS.credentialMismatch.reason:
      return `Use the API key or the CLI login that booked it. ${CLOUD_CONNECTION_FORGET_HINT} ${CLOUD_CONNECTION_DROP_CREDENTIAL_HINT}`;
    case CLOUD_CONNECTION_REASONS.allocationUnconfirmed.reason:
      return `Check the allocation with the hosted broker under the original account and retry. ${CLOUD_CONNECTION_FORGET_HINT}`;
    case CLOUD_CONNECTION_REASONS.rollbackFailed.reason:
      return `A failed connect did not confirm that the session it started has ended. Run agent-device disconnect --session <name> to finish the cleanup, or run connect again: it retries the cleanup first. ${CLOUD_CONNECTION_FORGET_HINT}`;
    case CLOUD_CONNECTION_REASONS.kindConflict.reason:
      return 'Run agent-device disconnect --session <name> first, then connect again. --force does not switch between a direct and a hosted connection.';
    default:
      return 'Run agent-device disconnect in this session to recover it, then reconnect.';
  }
}

/**
 * A `connect cloud` session never used --daemon-base-url, so an unreachable remote daemon there means
 * the hosted device stopped responding, and reconnecting is the way back.
 */
export function withHostedDeviceHint(error: AppError, session: string): void {
  if (error.details?.reason !== 'remote_daemon_unavailable') return;
  const name = shellQuoteIfNeeded(session);
  error.details = {
    ...error.details,
    hint: `The hosted device for session ${name} stopped responding. Run agent-device disconnect --session ${name}, then agent-device connect cloud --session ${name} with your original options.`,
  };
}
