import { constants, lstatSync, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCmd } from '@agent-device/host-kit/command';
import { makeHostTemporaryDirectory } from '@agent-device/host-kit/host-file';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { writeStderr } from '../process-exit.ts';

const BUILD_REASONS = {
  // Git could not list the working tree or the index has unresolved conflicts.
  git: { reason: 'build_git_unavailable' },
  // A tracked submodule requires a separate checkout.
  submodule: { reason: 'build_submodule' },
  // A source path is unsafe or an explicit file is missing.
  path: { reason: 'build_invalid_path' },
  // A symbolic link leaves the source tree.
  escape: { reason: 'build_link_escape' },
  // The working file is a Git LFS pointer. Run git lfs pull.
  pointer: { reason: 'build_lfs_pointer' },
  // A source file changed during staging. Retry after saving your work.
  changed: { reason: 'build_source_changed' },
  // The working files could not be staged.
  staging: { reason: 'build_staging_failed' },
} as const satisfies ReasonTable<'build'>;

type FileEntry = { path: string; bytes: number; edited: boolean; target?: string };
type Link = FileEntry & { target: string };
export type Preview = {
  projectDir: string;
  files: FileEntry[];
  untracked: string[];
  omitted: (
    | { path: string; reason: 'secret' | 'missing' | 'hidden-edits' }
    | { path: string; reason: 'target-omitted'; target: string }
  )[];
};
const secret =
  /^(?:\.env\..*|\.envrc|credentials\.json|\.npmrc|\.netrc|id_(?:rsa|ecdsa|ed25519)|.*\.(?:env|pem|key|p8|p12|pfx|mobileprovision|keystore|jks))$/is;

function omissionReason(file: string, stat: Stats | undefined, hidden: boolean) {
  if (!stat) return 'missing';
  if (secret.test(path.basename(file))) return 'secret';
  if (hidden) return 'hidden-edits';
}

function refuse(kind: keyof typeof BUILD_REASONS, message: string, file: string): never {
  const details = { ...BUILD_REASONS[kind], path: file };
  throw new AppError('INVALID_ARGS', message + ' ' + JSON.stringify(file), details);
}

function sourceChanged(file: string): never {
  const details = { ...BUILD_REASONS.changed, path: file, retriable: true };
  const message = 'Source changed during staging: ' + JSON.stringify(file);
  throw new AppError('COMMAND_FAILED', message, details);
}

async function git(host: HostEnvironment, signal: AbortSignal, args: string[], stdin?: string) {
  const { PATH, HOME, USERPROFILE, XDG_CONFIG_HOME } = host.env;
  const config = Object.entries(host.env).filter(([name]) => /^GIT_CONFIG/i.test(name));
  const env = { PATH, HOME, USERPROFILE, XDG_CONFIG_HOME, ...Object.fromEntries(config) };
  try {
    const { stdout } = await runCmd('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd: host.cwd,
      stdin,
      signal,
      env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    });
    if (stdout.includes('\uFFFD')) throw new Error('Expected UTF-8 filenames.');
    return stdout;
  } catch (error) {
    const message = 'Could not read the Git working tree.';
    throw new AppError('INVALID_ARGS', message, BUILD_REASONS.git, error);
  }
}

function parseIndex(index: string) {
  const tracked = new Set<string>();
  const hidden = new Set<string>();
  for (const row of index.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    const file = row.slice(tab + 1);
    if (row.startsWith('160000 ', 2))
      refuse('submodule', 'Build source contains a submodule:', file);
    if (row[tab - 1] !== '0') refuse('git', 'Resolve the Git conflict in', file);
    // ls-files -v marks skip-worktree with S and assume-unchanged with a lowercase tag.
    if (/^[Sa-z] /.test(row)) hidden.add(file);
    tracked.add(file);
  }
  return { tracked, hidden };
}

async function statusRows(repo: HostEnvironment, signal: AbortSignal, staged?: string) {
  const status = await git(repo, signal, [
    '--no-optional-locks',
    ...(staged ? [`--work-tree=${staged}`] : []),
    'status',
    '--ignore-submodules=all',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    staged ? '--untracked-files=no' : '--untracked-files=all',
  ]);
  return status.split('\0').filter(Boolean);
}

async function sourceIndex(host: HostEnvironment, signal: AbortSignal, named: Set<string>) {
  const top = await git(host, signal, ['rev-parse', '--show-toplevel']);
  const root = top.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
  const repo = { ...host, cwd: root };
  const started = Date.now();
  const [index, status] = await Promise.all([
    git(repo, signal, ['ls-files', '--stage', '-v', '-z']),
    statusRows(repo, signal),
  ]);
  const { tracked, hidden } = parseIndex(index);
  const attrs = ['check-attr', '-z', '--stdin', 'filter', 'ident'];
  const fields = (await git(repo, signal, attrs, [...tracked, ''].join('\0'))).split('\0');
  for (let i = 0; i < fields.length - 1; i += 3) {
    const value = fields[i + 2];
    if (value === 'unset' || value === 'unspecified') continue;
    if (fields[i + 1] !== 'filter' || value !== 'lfs') hidden.add(fields[i]!);
  }
  const changed = new Set([...named].filter((file) => !tracked.has(file)));
  const untracked: string[] = [];
  for (const row of status) {
    const file = row.slice(3);
    if (tracked.has(file)) changed.add(file);
    else if (row.startsWith('?? ') && !named.has(file)) untracked.push(file);
  }
  return { root, tracked, changed, hidden, untracked, started };
}

function inspect(root: string, file: string) {
  const parts = file.split('/');
  if (
    path.isAbsolute(file) ||
    file.includes('\\') ||
    parts.some((p) => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')
  )
    refuse('path', 'Expected a repository-relative file:', file);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const parent = lstatSync(current, { throwIfNoEntry: false });
    if (!parent) return;
    if (!parent.isDirectory())
      refuse('path', 'Cannot stage through a link or non-directory:', file);
  }
  const stat = lstatSync(path.join(root, file), { throwIfNoEntry: false });
  if (stat && !stat.isFile() && !stat.isSymbolicLink())
    refuse('path', 'Expected a working file:', file);
  return stat;
}

async function copy(root: string, dest: string, file: string, stat: Stats) {
  const source = path.join(root, file);
  await fs.copyFile(source, dest, constants.COPYFILE_EXCL);
  const after = await fs.lstat(source);
  if (stat.ctimeMs !== after.ctimeMs || stat.size !== after.size) sourceChanged(file);
  const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/;
  if (stat.size <= 1024 && pointer.test(await fs.readFile(dest, 'utf8')))
    refuse('pointer', 'Run git lfs pull to replace the Git LFS pointer in', file);
  return stat.size;
}

function checkTarget(root: string, resolved: string, file: string) {
  const relative = path.relative(root, resolved);
  if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative))
    refuse('escape', 'Link points outside the repository:', file);
}

async function readLink(root: string, file: string) {
  const dir = path.dirname(path.join(root, file));
  const target = await fs.readlink(path.join(root, file));
  if (target.includes('\\')) refuse('escape', 'Link points outside the repository:', file);
  checkTarget(root, path.resolve(dir, target), file);
  return path.isAbsolute(target) ? path.relative(dir, target) || '.' : target;
}

async function keepLink(root: string, link: Link) {
  const dest = path.join(root, link.path);
  try {
    checkTarget(root, await fs.realpath(dest), link.path);
    return true;
  } catch (error) {
    if (!['ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw error;
    await fs.unlink(dest);
    for (let dir = path.dirname(dest); dir !== root; dir = path.dirname(dir)) {
      if ((await fs.readdir(dir)).length) break;
      await fs.rmdir(dir);
    }
    return false;
  }
}

async function stageLinks(preview: Preview, links: Set<Link>, dir: string, signal: AbortSignal) {
  if (!links.size) return;
  const root = await fs.realpath(dir);
  for (const link of links) {
    signal.throwIfAborted();
    await fs.symlink(link.target, path.join(root, link.path));
  }
  // Removing the last child of a directory can invalidate an earlier link to it.
  let count: number;
  do {
    count = links.size;
    for (const link of links) {
      signal.throwIfAborted();
      if (await keepLink(root, link)) continue;
      links.delete(link);
      preview.omitted.push({ path: link.path, target: link.target, reason: 'target-omitted' });
    }
  } while (links.size !== count);
  for (const link of links) preview.files.push(link);
}

async function stageEntry(root: string, dest: string, file: string, stat: Stats) {
  try {
    if (stat.isSymbolicLink()) return await readLink(root, file);
    return await copy(root, dest, file, stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') sourceChanged(file);
    throw error;
  }
}

async function checkStagedFiles(
  repo: HostEnvironment,
  signal: AbortSignal,
  sourceDir: string,
  files: FileEntry[],
) {
  // A save after Git's first read can have a ctime at or before the wall-clock cutoff.
  if (!files.some((file) => !file.edited)) return;
  const rows = await statusRows(repo, signal, sourceDir);
  const changed = new Set(rows.map((row) => row.slice(3)));
  for (const file of files) {
    if (!file.edited && changed.has(file.path)) sourceChanged(file.path);
  }
}

async function stageSources(
  host: HostEnvironment,
  named: Set<string>,
  sourceDir: string,
  signal: AbortSignal,
) {
  const index = await sourceIndex(host, signal, named);
  const { root, tracked, changed, hidden, untracked, started } = index;
  const projectDir = path.relative(root, await fs.realpath(host.cwd)) || '.';
  const preview: Preview = { projectDir, files: [], omitted: [], untracked };
  const links = new Set<Link>();
  for (const file of new Set([...tracked, ...named])) {
    signal.throwIfAborted();
    const stat = inspect(root, file);
    const reason = omissionReason(file, stat, hidden.has(file));
    if (reason && !named.has(file)) {
      preview.omitted.push({ path: file, reason });
      continue;
    }
    if (!stat) refuse('path', 'Expected a working file:', file);
    const edited = changed.has(file) || hidden.has(file);
    if (!edited && stat.ctimeMs > started) sourceChanged(file);
    const dest = path.join(sourceDir, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const value = await stageEntry(root, dest, file, stat);
    if (typeof value === 'string')
      links.add({ path: file, target: value, bytes: Buffer.byteLength(value), edited });
    else preview.files.push({ path: file, bytes: value, edited });
  }
  await checkStagedFiles({ ...host, cwd: root }, signal, sourceDir, preview.files);
  await stageLinks(preview, links, sourceDir, signal);
  return preview;
}

export type BuildCleanup = { outDir: string; keep?: boolean; pending?: Promise<unknown> };

export async function withBuildSource<T>(
  host: HostEnvironment,
  extra: string[],
  signal: AbortSignal,
  consume: (preview: Preview, sourceDir: string, cleanup: BuildCleanup) => Promise<T>,
) {
  function stagingError(error: unknown): never {
    if (signal.aborted) throw createRequestCanceledError();
    if (error instanceof AppError) throw error;
    const message = 'Could not stage build source.';
    throw new AppError('COMMAND_FAILED', message, BUILD_REASONS.staging, error);
  }
  const root = await makeHostTemporaryDirectory('agent-device-build-').catch(stagingError);
  const source = path.join(root, 'source');
  const cleanup: BuildCleanup = { outDir: path.join(root, 'output') };
  const remove = async () => {
    for (const dir of cleanup.keep ? [source, cleanup.outDir] : [root])
      await fs
        .rm(dir, { recursive: true, force: true })
        .catch(() =>
          writeStderr(`Warning: Could not remove temporary build folder ${JSON.stringify(dir)}.\n`),
        );
  };
  try {
    await fs.mkdir(source).catch(stagingError);
    await fs.mkdir(cleanup.outDir).catch(stagingError);
    const preview = await stageSources(host, new Set(extra), source, signal).catch(stagingError);
    if (signal.aborted) throw createRequestCanceledError();
    return await consume(preview, source, cleanup);
  } finally {
    if (cleanup.pending) {
      writeStderr(
        `Warning: Builder still using ${JSON.stringify(root)}. Remove it after the builder exits.\n`,
      );
      void cleanup.pending.then(remove, remove);
    } else await remove();
  }
}
