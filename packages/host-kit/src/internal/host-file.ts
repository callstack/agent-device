import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** The effective account's home from the OS, independent of HOME overrides. */
export function hostAccountHomeDirectory(): string | undefined {
  try {
    return os.userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

export function hostHomeDirectory(): string {
  return os.homedir();
}

/**
 * The home directory a named host names for itself: its own HOME (or USERPROFILE on Windows).
 * Returns undefined when the host env names no home; callers must fail closed or skip the
 * home-bound lookup, never fall back to `os.homedir()`, because the process home is an ambient
 * read that #3753 forbids. Derive per-runtime home config through this (#3794).
 */
export function hostHomeDirectoryFromEnv(
  env: Record<string, string | undefined>,
): string | undefined {
  return env['HOME'] ?? env['USERPROFILE'];
}

export function hostTemporaryDirectory(): string {
  return os.tmpdir();
}

export async function makeHostTemporaryDirectory(prefix: string): Promise<string> {
  return await fsPromises.mkdtemp(path.join(hostTemporaryDirectory(), prefix));
}

export async function ensureHostDirectory(directoryPath: string): Promise<void> {
  await fsPromises.mkdir(directoryPath, { recursive: true });
}

export async function readHostTextFile(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  return await fsPromises.readFile(filePath, { encoding: 'utf8', signal: options.signal });
}

export async function readHostBinaryFile(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<Buffer> {
  return await fsPromises.readFile(filePath, { signal: options.signal });
}

export async function readHostDirectory(
  directoryPath: string,
  options: { withFileTypes: true },
): Promise<fs.Dirent[]>;
export async function readHostDirectory(
  directoryPath: string,
  options?: { withFileTypes?: false },
): Promise<string[]>;
export async function readHostDirectory(
  directoryPath: string,
  options: { withFileTypes?: boolean } = {},
): Promise<string[] | fs.Dirent[]> {
  if (options.withFileTypes === true) {
    return await fsPromises.readdir(directoryPath, { withFileTypes: true });
  }
  return await fsPromises.readdir(directoryPath);
}

export async function hostFileStat(filePath: string): Promise<fs.Stats> {
  return await fsPromises.stat(filePath);
}

export async function writeHostTextFile(filePath: string, contents: string): Promise<void> {
  await fsPromises.writeFile(filePath, contents, 'utf8');
}

export async function writeHostBinaryFile(filePath: string, contents: Uint8Array): Promise<void> {
  await fsPromises.writeFile(filePath, contents);
}

export async function removeHostPath(filePath: string): Promise<void> {
  await fsPromises.rm(filePath, { recursive: true, force: true });
}

export async function unlinkHostFile(filePath: string): Promise<void> {
  await fsPromises.unlink(filePath);
}

export async function copyHostFile(sourcePath: string, destinationPath: string): Promise<void> {
  await fsPromises.copyFile(sourcePath, destinationPath);
}

type AppErrorCtor = typeof import('@agent-device/kernel/errors').AppError;

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isOutsideContainer(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !rel || rel.startsWith('..') || path.isAbsolute(rel);
}

async function resolveContainerRoot(
  containerPath: string,
  AppError: AppErrorCtor,
): Promise<string> {
  try {
    return await fsPromises.realpath(containerPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new AppError('INVALID_ARGS', `Simulator container path not found: ${containerPath}`);
    }
    throw error;
  }
}

async function openNoFollowFile(
  candidate: string,
  relativeSourcePath: string,
  AppError: AppErrorCtor,
): Promise<fsPromises.FileHandle> {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  try {
    return await fsPromises.open(candidate, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw new AppError('INVALID_ARGS', 'Simulator container path must not be a symlink.');
    }
    if (isMissingPathError(error)) {
      throw new AppError(
        'INVALID_ARGS',
        `Simulator container file not found: ${relativeSourcePath}`,
      );
    }
    throw error;
  }
}

async function assertHandleContained(
  handle: fsPromises.FileHandle,
  root: string,
  candidate: string,
  relativeSourcePath: string,
  AppError: AppErrorCtor,
): Promise<void> {
  const openedStat = await handle.stat();
  if (!openedStat.isFile()) {
    throw new AppError('INVALID_ARGS', 'Simulator container path must be a contained file.');
  }
  let resolved: string;
  let resolvedStat: fs.Stats;
  try {
    resolved = await fsPromises.realpath(candidate);
    resolvedStat = await fsPromises.lstat(resolved);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new AppError(
        'INVALID_ARGS',
        `Simulator container file not found: ${relativeSourcePath}`,
      );
    }
    throw error;
  }
  if (
    isOutsideContainer(root, resolved) ||
    !resolvedStat.isFile() ||
    resolvedStat.dev !== openedStat.dev ||
    resolvedStat.ino !== openedStat.ino
  ) {
    throw new AppError('INVALID_ARGS', 'Simulator container path must be a contained file.');
  }
}

/**
 * Opens and copies a regular file contained under `containerPath` from the verified FileHandle
 * without re-opening the path, preventing symlink-swap TOCTOU races and mapping ENOENT/ENOTDIR
 * and symlink/escape failures to typed INVALID_ARGS errors. `signal` cancels only until the
 * destination is opened: an open write completes, because aborting it would leave a partial file.
 */
export async function copyContainedHostFile(
  containerPath: string,
  relativeSourcePath: string,
  destinationPath: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const { signal } = options;
  signal?.throwIfAborted();
  const [{ pipeline }, { AppError }] = await Promise.all([
    import('node:stream/promises'),
    import('@agent-device/kernel/errors'),
  ]);
  const root = await resolveContainerRoot(containerPath, AppError);
  const candidate = path.resolve(root, relativeSourcePath);
  if (isOutsideContainer(root, candidate)) {
    throw new AppError('INVALID_ARGS', 'Simulator container path escapes container root.');
  }
  const handle = await openNoFollowFile(candidate, relativeSourcePath, AppError);
  try {
    await assertHandleContained(handle, root, candidate, relativeSourcePath, AppError);
    await ensureHostDirectory(path.dirname(destinationPath));
    signal?.throwIfAborted();
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      fs.createWriteStream(destinationPath),
    );
  } finally {
    await handle.close();
  }
}

export async function copyHostPath(sourcePath: string, destinationPath: string): Promise<void> {
  await fsPromises.cp(sourcePath, destinationPath, { recursive: true });
}

export async function renameHostPath(sourcePath: string, destinationPath: string): Promise<void> {
  await fsPromises.rename(sourcePath, destinationPath);
}

export async function chmodHostFile(filePath: string, mode: number): Promise<void> {
  await fsPromises.chmod(filePath, mode);
}

export async function accessHostFile(filePath: string): Promise<void> {
  await fsPromises.access(filePath);
}

export async function removeHostDirectory(directoryPath: string): Promise<void> {
  await removeHostPath(directoryPath);
}

export function ensureHostDirectorySync(directoryPath: string): void {
  fs.mkdirSync(directoryPath, { recursive: true });
}

export function readHostTextFileSync(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

export function writeHostTextFileSync(filePath: string, contents: string): void {
  fs.writeFileSync(filePath, contents, 'utf8');
}

export function hostFileExistsSync(filePath: string): boolean {
  return fs.existsSync(filePath);
}

/** Whether the host has a file at `path`, whatever its permissions, without reading it. */
export async function hostFileExists(filePath: string): Promise<boolean> {
  try {
    await fsPromises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function hostFileStatSync(filePath: string): fs.Stats {
  return fs.statSync(filePath);
}

export function hostFileLstatSync(filePath: string): fs.Stats {
  return fs.lstatSync(filePath);
}

export function readHostSymbolicLinkSync(filePath: string): string {
  return fs.readlinkSync(filePath);
}

export function removeHostFileSync(filePath: string): void {
  fs.unlinkSync(filePath);
}

export function linkHostFileSync(source: string, destination: string): void {
  fs.linkSync(source, destination);
}

export async function removeEmptyHostDirectory(directory: string): Promise<void> {
  await fs.promises.rmdir(directory);
}

export function createHostDirectoryLinkSync(targetPath: string, linkPath: string): void {
  fs.symlinkSync(targetPath, linkPath, 'dir');
}

export function readHostDirectorySync(directoryPath: string): string[] {
  return fs.readdirSync(directoryPath);
}

export function realHostPathSync(filePath: string): string {
  return fs.realpathSync.native(filePath);
}
