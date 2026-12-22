import fs, { type Stats } from 'node:fs';
import { untrustedAncestryExposure } from './internal/script-destination.ts';

export {
  isAtomicPublishTemporaryPath,
  publishDurableFileSync,
  publishFileSync,
  publishWrittenFile,
  type DurableFilePublishMode,
} from './internal/atomic-publish.ts';
export {
  admitPrivateRoot,
  type PrivateRootAdmission,
  prepareScriptDestination,
  publishScriptFileSync,
  type ScriptDestinationOptions,
} from './internal/script-destination.ts';
export { scriptAncestryReason } from './internal/script-destination-refusal.ts';
export { resolveScriptDestination } from './internal/entry-name.ts';
export {
  assertScriptTargetVacant,
  lstatIfPresent,
  NOT_REGULAR_FILE_HINT,
  openVerifiedFileForAppend,
  openVerifiedFileForRead,
  openVerifiedFileForTruncate,
} from './internal/verified-file.ts';
export {
  acquireProcessLock,
  acquireProcessLockAcquisition,
  tryAcquireProcessLock,
  inspectProcessLock,
  readProcessLock,
  withProcessLock,
  withProcessGuardSync,
  type ProcessLockAcquisition,
  type ProcessLockAttempt,
  type ProcessLockInspection,
  type ProcessLockReading,
  type ProcessLockOwner,
  type ProcessLockRelease,
  PROCESS_LOCK_REASONS,
} from './internal/process-lock.ts';

/**
 * Identifies the file at a path by device, inode, size and nanosecond ctime, so any replacement or
 * write changes it. Undefined when nothing is there.
 */
export function readFileIdentity(filePath: string): string | undefined {
  const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stat && fileIdentity(stat);
}

/** Read the socket type, permissions and identity without following links or racing a second stat. */
export function readSocketIdentity(filePath: string) {
  // A non-bigint socket stat can break subsequent realpath resolution in Node 24.13.
  const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isSocket()) return undefined;
  return { identity: fileIdentity(stat), uid: Number(stat.uid), mode: Number(stat.mode) };
}

function fileIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`;
}

/** Identifies the current output at a path. Directory identity stays stable as entries change. */
export function outputFileIdentity(stat: Stats): string {
  const inode = `${stat.dev}:${stat.ino}`;
  return stat.isDirectory() ? inode : `${inode}:${stat.size}:${stat.mtimeMs}`;
}

/** sockaddr_un.sun_path includes the trailing NUL. Linux has 108 bytes, Darwin has 104. */
export function unixSocketPathFits(file: string): boolean {
  const capacity = process.platform === 'linux' ? 108 : 104;
  return Buffer.byteLength(file) < capacity;
}

/** The entry must be a directory owned by this user and writable only by that user. */
export function isOwnerControlledDirectory(stat: Stats): boolean {
  return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0;
}

/** Walk the spelled POSIX path without following links. The final directory must belong to this user. */
export function isOwnerControlledDirectoryPath(directory: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || !directory.startsWith('/')) return false;
  const trust = { uid, closedToOwnGroup: true };
  let current = '/';
  let stat = fs.lstatSync(current);
  for (const component of directory.split('/')) {
    if (!component || component === '.') continue;
    if (component === '..' || untrustedAncestryExposure(stat, trust)) return false;
    current += component;
    const child = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!child?.isDirectory()) return false;
    stat = child;
    current += '/';
  }
  return isOwnerControlledDirectory(stat);
}
