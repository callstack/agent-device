// Where saved connections live, who owns each file, and how a file an older build wrote moves to its
// owner. Every move and removal runs under one guard per state directory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isHardLinkRefusal,
  publishFileSync,
  withProcessGuardSync,
} from '@agent-device/host-kit/file';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const REMOTE_CONNECTION_STATE_REASONS = {
  // A saved connection file cannot be used for the session a command named: it names another session,
  // a record from an older build cannot move to its session file because that file already exists, or
  // the active-session pointer path holds a record whose owner is unproven. The refused file is kept,
  // and so is the occupied session file.
  sessionMismatch: { reason: 'connection_session_mismatch' },
  // The session's own saved connection file, or the active-session pointer, could not be read or
  // parsed, so no session is known to own it. It was neither replaced nor removed.
  ownerUnknown: { reason: 'connection_record_owner_unknown' },
  // The saved connection changed after the command selected it. Retry with --state-dir set to the
  // state directory of the original command or its profile, and drop or replace the obsolete
  // --remote-config.
  changed: { reason: 'connection_record_changed' },
  // A record from an older build cannot move to its session file, because the volume or the file's
  // permissions refuse the hard link that moves it. The older file is kept.
  migrationUnsupported: { reason: 'connection_record_migration_unsupported' },
} as const satisfies ReasonTable<'remote connections'>;

/** The pointer to the machine-wide active session. It is not a session record and never names one. */
const ACTIVE_SESSION_FILE_NAME = '.active-session.json';

/** A session name that is a file name on its own. It cannot start with `.`, so it never names the pointer. */
const PLAIN_SESSION_NAME = /^[a-z0-9_-][a-z0-9._-]*$/;

export function remoteConnectionRecordsDir(stateDir: string): string {
  return path.join(stateDir, 'remote-connections');
}

/**
 * Whether the state directory has no saved-connection directory, so a removal has nothing to claim.
 * The caller must then touch no record: no guard covers this answer, and another process can publish
 * the first record right after it.
 */
export function lacksRemoteConnectionRecords(stateDir: string): boolean {
  try {
    fs.statSync(remoteConnectionRecordsDir(stateDir));
    return false;
  } catch (error) {
    return isMissingPathError(error);
  }
}

/**
 * Runs one save or removal while no other process checks, moves, writes or removes a saved
 * connection in this state directory. An older build's file name can open another session's file, so
 * an owner check holds only until another process changes that name.
 *
 * When a filesystem call refuses the work and a file it needs cannot be read, the unknown owner is
 * the refusal. The work needs the record of each of `sessions`. A save also names `pointerWriter`,
 * because it needs the active-session pointer.
 */
export function withRemoteConnectionRecords<T>(
  stateDir: string,
  needs: Readonly<{ sessions: readonly string[]; pointerWriter?: string }>,
  step: () => T,
): T {
  const recordsDir = remoteConnectionRecordsDir(stateDir);
  try {
    return withProcessGuardSync(
      {
        lockDirPath: path.join(stateDir, '.records.lock'),
        description: 'saved remote connections',
      },
      step,
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (needs.pointerWriter !== undefined) {
      assertOwnerReadable(needs.pointerWriter, activeConnectionStatePath(stateDir));
    }
    for (const session of needs.sessions) {
      assertOwnerReadable(session, canonicalRemoteConnectionStatePath(recordsDir, session));
    }
    throw error;
  }
}

function assertOwnerReadable(session: string, recordPath: string): void {
  const file = readRecordFile(recordPath);
  if (file.kind === 'unknown') throw recordOwnerUnknownError(session, recordPath, file.cause);
}

export function sessionMismatchError(
  session: string,
  recordPath: string,
  message: string,
): AppError {
  return new AppError('COMMAND_FAILED', message, {
    reason: REMOTE_CONNECTION_STATE_REASONS.sessionMismatch.reason,
    session,
    recordPath,
    hint: `Remove ${recordPath} only if no session needs the connection it holds.`,
  });
}

const RECORD_CHANGED_HINT =
  'Retry with --state-dir set to the state directory of the original command or its profile, and drop or replace the obsolete --remote-config.';

export function recordChangedError(
  location: Readonly<{ stateDir: string; session: string }>,
): AppError {
  const { stateDir, session } = location;
  return new AppError('COMMAND_FAILED', 'The saved connection changed during this command.', {
    reason: REMOTE_CONNECTION_STATE_REASONS.changed.reason,
    session,
    stateDir,
    // CONSERVATIVE: The hint names no path. Error output trims, bounds and collapses whitespace in
    // the hint, which can change a quoted path or cut the advice after it; details.stateDir carries
    // the path instead. Revisit if error output stops rewriting hints.
    hint: RECORD_CHANGED_HINT,
  });
}

export function recordOwnerUnknownError(
  session: string,
  recordPath: string,
  cause: unknown,
): AppError {
  return new AppError('COMMAND_FAILED', 'The saved connection file could not be read.', {
    reason: REMOTE_CONNECTION_STATE_REASONS.ownerUnknown.reason,
    session,
    recordPath,
    cause: cause instanceof Error ? cause.message : String(cause),
    hint: `Make ${recordPath} readable, or remove it if no session needs it.`,
  });
}

function migrationUnsupportedError(
  session: string,
  recordPath: string,
  targetPath: string,
  cause: Error,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'An older saved connection cannot move to its session file with a hard link.',
    {
      reason: REMOTE_CONNECTION_STATE_REASONS.migrationUnsupported.reason,
      session,
      recordPath,
      targetPath,
      cause: cause.message,
      hint: `After renaming the file, retry an unnamed disconnect with --session=${quoteShellWord(session)}. Rename ${recordPath} to ${targetPath} only if that path is empty.`,
    },
  );
}

// The quoting of `shellQuote` from kernel/device-shell, kept local: the CLI entry evaluates this
// file eagerly, and that import would add a module to its closure for one hint.
function quoteShellWord(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

export function isMissingPathError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Where a session's saved connection lives. The name alone decides it, and no two sessions share it.
 *
 * A plain name is stored under itself. Any other name is stored under the SHA-256 of its UTF-16 code
 * units, so names that differ only in case, or in lone surrogates, get different files. Neither form
 * can be a case alias of another session's file or of the active-session pointer.
 */
export function canonicalRemoteConnectionStatePath(recordsDir: string, session: string): string {
  if (PLAIN_SESSION_NAME.test(session)) return path.join(recordsDir, `${session}.json`);
  const identity = crypto
    .createHash('sha256')
    .update(Buffer.from(session, 'utf16le'))
    .digest('hex');
  return path.join(recordsDir, `~${identity}.json`);
}

/**
 * The file name a build that sanitized session names wrote for `session`. On a case-insensitive
 * filesystem it also opens the file of any session whose name differs only in case.
 */
export function legacyRemoteConnectionFileName(session: string): string {
  if (session === '') return 'default.json';
  const safe = session.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
  if (safe === session) return `${safe}.json`;
  const suffix = crypto.createHash('sha256').update(session).digest('hex').slice(0, 8);
  return `${safe}-${suffix}.json`;
}

export type RecordFile =
  | { kind: 'absent' }
  /** The file exists but could not be read or parsed, or names no session: its owner is unknown. */
  | { kind: 'unknown'; cause: unknown }
  | OwnedRecordFile;

type OwnedRecordFile = { kind: 'owned'; session: string; record: Record<string, unknown> };

/** What the file at `filePath` holds. Only `ENOENT` means absent. */
export function readRecordFile(filePath: string): RecordFile {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'absent' } : { kind: 'unknown', cause: error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { kind: 'unknown', cause: error };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'unknown', cause: 'The file holds no JSON object.' };
  }
  const record = parsed as Record<string, unknown>;
  return typeof record.session === 'string'
    ? { kind: 'owned', session: record.session, record }
    : { kind: 'unknown', cause: 'The file names no session.' };
}

/** The session of every saved connection, or the refusal for a file that names none. */
export function listRemoteConnectionSessions(stateDir: string): Array<string | AppError> {
  if (lacksRemoteConnectionRecords(stateDir)) return [];
  const recordsDir = remoteConnectionRecordsDir(stateDir);
  const names = fs.readdirSync(recordsDir).filter((name) => name.endsWith('.json'));
  return names.flatMap((name): Array<string | AppError> => {
    const source = path.join(recordsDir, name);
    const file = readRecordFile(source);
    if (file.kind === 'unknown') {
      return [recordOwnerUnknownError(path.basename(name, '.json'), source, file.cause)];
    }
    return file.kind === 'absent' || isActiveSessionPointer(file.record) ? [] : [file.session];
  });
}

/** Whether a parsed file is an active-session pointer, which holds only the session it points at. */
export function isActiveSessionPointer(record: Record<string, unknown>): boolean {
  return Object.keys(record).every((key) => key === 'session');
}

/**
 * Moves a record an older build left at `source` to its owner's own path, then retires `source`. At
 * the active-session pointer path a pointer to the same owner replaces the record, so the connection
 * stays the active one; elsewhere `source` is removed.
 *
 * The owner is the session the record names, and only when `source` is a name an older build wrote
 * for that session, compared case-insensitively. A file whose owner is unknown or unproven is left
 * in place. When the owner's own path is already taken by a different file, or the file cannot be
 * hard-linked, `source` is kept and the command is refused.
 *
 * Runs only inside {@link withRemoteConnectionRecords}.
 */
export function migrateLegacyRemoteConnectionState(options: {
  stateDir: string;
  source: string;
  session: string;
}): boolean {
  const recordsDir = remoteConnectionRecordsDir(options.stateDir);
  const file = readRecordFile(options.source);
  if (file.kind !== 'owned' || !isMovableLegacyRecord(recordsDir, options.source, file)) {
    return false;
  }
  const target = canonicalRemoteConnectionStatePath(recordsDir, file.session);
  try {
    fs.linkSync(options.source, target);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (isHardLinkRefusal(failure)) {
      throw migrationUnsupportedError(file.session, options.source, target, failure);
    }
    if (failure.code !== 'EEXIST') throw error;
    if (!isSameFile(options.source, target)) {
      throw sessionMismatchError(
        options.session,
        options.source,
        'An older saved connection cannot move to its session file, because that file already exists.',
      );
    }
  }
  const activePath = activeConnectionStatePath(options.stateDir);
  // A case alias of the pointer path is the pointer only where the volume folds the two names.
  if (fs.existsSync(activePath) && isSameFile(options.source, activePath)) {
    writeActiveSessionPointer(options.stateDir, file.session);
  } else {
    fs.rmSync(options.source, { force: true });
  }
  return true;
}

/**
 * Whether `file` is a record an older build left at `source` for the session it names: `source` is a
 * name an older build wrote for that session, compared case-insensitively, and not its own path. A
 * pointer at the active-session pointer path, or at a case alias of it, is no record.
 */
export function isMovableLegacyRecord(
  recordsDir: string,
  source: string,
  file: OwnedRecordFile,
): boolean {
  const sourceName = path.basename(source).toLowerCase();
  if (sourceName === ACTIVE_SESSION_FILE_NAME && isActiveSessionPointer(file.record)) return false;
  // Canonical names hold no upper-case letters, so a name that folds onto the target IS the target.
  if (path.basename(canonicalRemoteConnectionStatePath(recordsDir, file.session)) === sourceName) {
    return false;
  }
  return legacyRemoteConnectionFileName(file.session).toLowerCase() === sourceName;
}

function isSameFile(left: string, right: string): boolean {
  const a = fs.statSync(left);
  const b = fs.statSync(right);
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Keeps a full record an older build wrote at the active-session pointer path, or at a case alias of
 * it, from being replaced by the next pointer write. A record whose owner is proven moves to that
 * owner's own path first. A file whose owner is unknown refuses the write.
 */
export function retireRecordAtActivePointer(stateDir: string, session: string): void {
  const activePath = activeConnectionStatePath(stateDir);
  const file = readRecordFile(activePath);
  if (file.kind === 'absent') return;
  if (file.kind === 'unknown') throw recordOwnerUnknownError(session, activePath, file.cause);
  if (isActiveSessionPointer(file.record)) return;
  if (migrateLegacyRemoteConnectionState({ stateDir, source: activePath, session })) return;
  throw sessionMismatchError(
    session,
    activePath,
    'The active-session pointer path holds a saved connection whose owner is unproven.',
  );
}

export function activeConnectionStatePath(stateDir: string): string {
  return path.join(remoteConnectionRecordsDir(stateDir), ACTIVE_SESSION_FILE_NAME);
}

/**
 * The session the active-session pointer names, or the owner of a full record an older build wrote at
 * the pointer path when that path is the older name of the session the record names.
 */
export function activeRecordOwner(stateDir: string): string | undefined {
  const activePath = activeConnectionStatePath(stateDir);
  const file = readRecordFile(activePath);
  if (file.kind !== 'owned') return undefined;
  const isPointer = isActiveSessionPointer(file.record);
  return isPointer || isMovableLegacyRecord(path.dirname(activePath), activePath, file)
    ? file.session
    : undefined;
}

export function writeActiveSessionPointer(stateDir: string, session: string): void {
  writeJsonFile(activeConnectionStatePath(stateDir), { session });
}

export function writeJsonFile(filePath: string, value: unknown): void {
  publishFileSync({
    destination: filePath,
    contents: `${JSON.stringify(value, null, 2)}\n`,
    mode: 0o600,
  });
}
