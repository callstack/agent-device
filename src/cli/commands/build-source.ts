import { constants, lstatSync, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCmd } from '@agent-device/host-kit/command';
import { makeHostTemporaryDirectory } from '@agent-device/host-kit/host-file';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { writeStderr } from '../process-exit.ts';

export const BUILD_REASONS = {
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

function omissionReason(file: string, stat: BigIntStats | undefined, hidden: boolean) {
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

function* parseAttributes(output: string) {
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.length % 3 !== 0)
    throw new AppError('INVALID_ARGS', 'Incomplete Git attribute record.', BUILD_REASONS.git);
  for (let i = 0; i < fields.length; i += 3)
    yield { path: fields[i]!, attribute: fields[i + 1]!, value: fields[i + 2]! };
}

async function sourceIndex(host: HostEnvironment, signal: AbortSignal, named: Set<string>) {
  const top = await git(host, signal, ['rev-parse', '--show-toplevel']);
  const root = top.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
  const repo = { ...host, cwd: root };
  const index = await git(repo, signal, ['ls-files', '--stage', '-v', '-z']);
  const { tracked, hidden } = parseIndex(index);
  const entries = new Map<string, BigIntStats | undefined>();
  for (const file of new Set([...tracked, ...named])) entries.set(file, inspect(root, file));
  const statusFlags = ['--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'];
  const attrs = ['check-attr', '-z', '--stdin', 'filter', 'ident'];
  const [status, attributes] = await Promise.all([
    git(repo, signal, ['--no-optional-locks', 'status', '--ignore-submodules=all', ...statusFlags]),
    git(repo, signal, attrs, [...tracked, ''].join('\0')),
  ]);
  for (const { path, attribute, value } of parseAttributes(attributes)) {
    if (value === 'unset' || value === 'unspecified') continue;
    if (attribute !== 'filter' || value !== 'lfs') hidden.add(path);
  }
  const changed = new Set([...named].filter((file) => !tracked.has(file)));
  const untracked: string[] = [];
  for (const row of status.split('\0').filter(Boolean)) {
    const file = row.slice(3);
    if (tracked.has(file)) changed.add(file);
    else if (row.startsWith('?? ') && !named.has(file)) untracked.push(file);
  }
  return { root, entries, changed, hidden, untracked };
}

function errno(error: unknown) {
  return isRecord(error) && typeof error.code === 'string' ? error.code : '';
}

function sourceStat(source: string) {
  try {
    return lstatSync(source, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if (errno(error) !== 'ENOTDIR') throw error;
  }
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
  const stat = sourceStat(path.join(root, file));
  if (stat && !stat.isFile() && !stat.isSymbolicLink())
    refuse('path', 'Expected a working file:', file);
  return stat;
}

function checkSource(file: string, before: BigIntStats, after: BigIntStats | undefined) {
  if (
    !after ||
    after.isFile() !== before.isFile() ||
    after.isSymbolicLink() !== before.isSymbolicLink() ||
    after.ino !== before.ino ||
    after.size !== before.size ||
    after.mtimeNs !== before.mtimeNs ||
    after.ctimeNs !== before.ctimeNs
  )
    sourceChanged(file);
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
    if (!['ENOENT', 'ELOOP', 'ENOTDIR'].includes(errno(error))) throw error;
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
  // Finish all directory and file writes before a staged link can redirect them.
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

async function stageEntry(
  root: string,
  dest: string,
  file: string,
  stat: BigIntStats,
): Promise<{ target: string } | { bytes: number }> {
  const source = path.join(root, file);
  checkSource(file, stat, inspect(root, file));
  let target: string | undefined;
  try {
    if (stat.isSymbolicLink()) target = await readLink(root, file);
    else await fs.copyFile(source, dest, constants.COPYFILE_EXCL);
  } finally {
    checkSource(file, stat, sourceStat(source));
  }
  if (target !== undefined) return { target };
  const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/;
  if (stat.size <= 1024n && pointer.test(await fs.readFile(dest, 'utf8')))
    refuse('pointer', 'Run git lfs pull to replace the Git LFS pointer in', file);
  return { bytes: Number(stat.size) };
}

async function stageSources(
  host: HostEnvironment,
  named: Set<string>,
  sourceDir: string,
  signal: AbortSignal,
) {
  const { root, entries, changed, hidden, untracked } = await sourceIndex(host, signal, named);
  const projectDir = path.relative(root, await fs.realpath(host.cwd)) || '.';
  const preview: Preview = { projectDir, files: [], omitted: [], untracked };
  const links = new Set<Link>();
  const directories = new Map<string, Promise<string | undefined>>();

  async function stage([file, stat]: [string, BigIntStats | undefined]) {
    signal.throwIfAborted();
    const reason = omissionReason(file, stat, hidden.has(file));
    if (reason && !named.has(file)) {
      preview.omitted.push({ path: file, reason });
      return;
    }
    if (!stat) refuse('path', 'Expected a working file:', file);
    const edited = changed.has(file) || hidden.has(file);
    const dest = path.join(sourceDir, file);
    const dir = path.dirname(dest);
    if (dir !== sourceDir) {
      if (!directories.has(dir)) directories.set(dir, fs.mkdir(dir, { recursive: true }));
      await directories.get(dir);
      signal.throwIfAborted();
    }
    const value = await stageEntry(root, dest, file, stat);
    return { file, edited, value };
  }

  const batchSize = 4;
  const files = [...entries];
  for (let i = 0; i < files.length; i += batchSize) {
    // Drain every write before cleanup and report failures in source order.
    const results = await Promise.allSettled(files.slice(i, i + batchSize).map(stage));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      if (!result.value) continue;
      const { file, value, edited } = result.value;
      if ('target' in value)
        links.add({ path: file, ...value, bytes: Buffer.byteLength(value.target), edited });
      else preview.files.push({ path: file, ...value, edited });
    }
  }
  await stageLinks(preview, links, sourceDir, signal);
  return preview;
}

export type BuildCleanup = { outDir: string; keep?: boolean; pending?: Promise<unknown> };

export async function withBuildSource<T>(
  host: HostEnvironment,
  extra: string[],
  signal: AbortSignal,
  consume: (preview: Preview, sourceDir: string, cleanup: BuildCleanup) => Promise<T>,
  onStagingEnd?: () => void,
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
  async function stage() {
    await fs.mkdir(source);
    await fs.mkdir(cleanup.outDir);
    const preview = await stageSources(host, new Set(extra), source, signal);
    signal.throwIfAborted();
    return preview;
  }
  try {
    const preview = await stage().finally(onStagingEnd).catch(stagingError);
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
