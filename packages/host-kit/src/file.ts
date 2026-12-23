import fs, { type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishDurableFileSync } from './internal/atomic-publish.ts';
import { openVerifiedFileForRead } from './internal/verified-file.ts';
import { untrustedAncestryExposure } from './internal/script-destination.ts';

export {
  isAtomicPublishTemporaryPath,
  publishDurableFileSync,
  publishFileSync,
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

/**
 * One private directory in the system temporary directory whose path the file `record` keeps, so a
 * later process can prove which one is its own. `open` creates it on first use and again after the
 * host cleaned it. `removeRecorded` deletes only a real directory of this user with `prefix` directly
 * in the temporary directory, refuses any other recorded path, and clears the record either way.
 */
export function privateTemporaryRoot(prefix: string, record: string) {
  const parent = path.resolve(os.tmpdir());
  let current: string | undefined;
  const isOwn = (root: string): boolean => {
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    return (
      path.dirname(root) === parent &&
      path.basename(root).startsWith(prefix) &&
      stat?.isDirectory() === true &&
      stat.uid === (process.getuid?.() ?? stat.uid)
    );
  };
  return {
    open(): string {
      if (current && isOwn(current)) return current;
      const root = fs.mkdtempSync(path.join(parent, prefix));
      publishDurableFileSync({ destination: record, contents: root });
      return (current = root);
    },
    remove(): void {
      if (current && isOwn(current)) fs.rmSync(current, { recursive: true, force: true });
    },
    removeRecorded(): void {
      const descriptor = openVerifiedFileForRead(record);
      if (descriptor === undefined) return;
      try {
        const root = fs.readFileSync(descriptor, 'utf8');
        if (isOwn(root)) fs.rmSync(root, { recursive: true });
        else if (fs.lstatSync(root, { throwIfNoEntry: false })) {
          throw new Error(`The recorded path is not a private temporary directory: ${root}`);
        }
      } finally {
        fs.closeSync(descriptor);
        fs.rmSync(record);
      }
    },
  };
}
