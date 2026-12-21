import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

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

export type ContainedHostFileCopyResult =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'symlink' | 'escapes-root' | 'not-regular-file' };

type ContainedCopyFailure = Extract<ContainedHostFileCopyResult, { ok: false }>;

function isStrictlyInsideDirectory(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function resolveContainedRoot(
  containerRoot: string,
): Promise<{ ok: true; realRoot: string } | ContainedCopyFailure> {
  try {
    return { ok: true, realRoot: await fsPromises.realpath(containerRoot) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, reason: 'not-found' };
    }
    throw error;
  }
}

async function verifyContainedPrefixes(
  realRoot: string,
  relativeSegments: readonly string[],
  signal?: AbortSignal,
): Promise<ContainedCopyFailure | undefined> {
  for (let index = 0; index < relativeSegments.length - 1; index += 1) {
    signal?.throwIfAborted();
    const prefixPath = path.resolve(realRoot, ...relativeSegments.slice(0, index + 1));
    if (!isStrictlyInsideDirectory(prefixPath, realRoot)) {
      return { ok: false, reason: 'escapes-root' };
    }
    try {
      const prefixStat = await fsPromises.lstat(prefixPath);
      if (prefixStat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'not-found' };
      throw error;
    }
  }
  return undefined;
}

async function openContainedFileHandle(
  candidate: string,
): Promise<{ ok: true; handle: fsPromises.FileHandle } | ContainedCopyFailure> {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  try {
    return { ok: true, handle: await fsPromises.open(candidate, openFlags) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'not-found' };
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'symlink' };
    if (code === 'EISDIR') return { ok: false, reason: 'not-regular-file' };
    throw error;
  }
}

async function verifyContainedFileHandle(
  handle: fsPromises.FileHandle,
  candidate: string,
  realRoot: string,
): Promise<ContainedCopyFailure | undefined> {
  const fdStat = await handle.stat();
  if (!fdStat.isFile()) return { ok: false, reason: 'not-regular-file' };
  const realTarget = await fsPromises.realpath(candidate);
  if (!isStrictlyInsideDirectory(realTarget, realRoot)) {
    return { ok: false, reason: 'escapes-root' };
  }
  const pathStat = await fsPromises.stat(realTarget);
  if (pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
    return { ok: false, reason: 'escapes-root' };
  }
  return undefined;
}

async function streamContainedHandleToFile(
  handle: fsPromises.FileHandle,
  destinationPath: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await ensureHostDirectory(path.dirname(destinationPath));
  signal?.throwIfAborted();
  try {
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      fs.createWriteStream(destinationPath),
      signal ? { signal } : {},
    );
  } catch (error) {
    await fsPromises.unlink(destinationPath).catch(() => {});
    throw error;
  }
}

/**
 * Copies a regular file located at `relativeSegments` inside `containerRoot` to `destinationPath`
 * via a no-follow file handle verified against the real container root, closing symlink TOCTOU gaps.
 */
export async function copyContainedHostFile(
  containerRoot: string,
  relativeSegments: readonly string[],
  destinationPath: string,
  options: { signal?: AbortSignal } = {},
): Promise<ContainedHostFileCopyResult> {
  options.signal?.throwIfAborted();
  const root = await resolveContainedRoot(containerRoot);
  if (!root.ok) return root;

  const prefixFailure = await verifyContainedPrefixes(
    root.realRoot,
    relativeSegments,
    options.signal,
  );
  if (prefixFailure) return prefixFailure;

  const candidate = path.resolve(root.realRoot, ...relativeSegments);
  if (!isStrictlyInsideDirectory(candidate, root.realRoot)) {
    return { ok: false, reason: 'escapes-root' };
  }
  options.signal?.throwIfAborted();

  const opened = await openContainedFileHandle(candidate);
  if (!opened.ok) return opened;

  try {
    const handleFailure = await verifyContainedFileHandle(opened.handle, candidate, root.realRoot);
    if (handleFailure) return handleFailure;
    await streamContainedHandleToFile(opened.handle, destinationPath, options.signal);
    return { ok: true };
  } finally {
    await opened.handle.close();
  }
}
