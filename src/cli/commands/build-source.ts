import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream, lstatSync, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { runCmd } from '@agent-device/host-kit/command';
import { makeHostTemporaryDirectory } from '@agent-device/host-kit/host-file';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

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
  // The working files could not be staged or removed.
  staging: { reason: 'build_staging_failed' },
} as const satisfies ReasonTable<'build'>;

type FileEntry = { path: string; bytes: number; edited: boolean; target?: string };
type Preview = {
  projectDir: string;
  files: FileEntry[];
  omitted: (
    | { path: string; reason: 'secret' | 'missing' }
    | { path: string; reason: 'target-omitted'; target: string }
  )[];
};
type IndexEntry = { mode: string; oid: string };
const secret =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|.*\.(?:pem|key|p8|p12|pfx|mobileprovision|keystore|jks|xcconfig))$/is;

function refuse(kind: keyof typeof BUILD_REASONS, message: string, file?: string): never {
  throw new AppError('INVALID_ARGS', file ? message + ' ' + JSON.stringify(file) : message, {
    ...BUILD_REASONS[kind],
    path: file,
  });
}

async function git(host: HostEnvironment, signal: AbortSignal, ...args: string[]) {
  try {
    const { stdout } = await runCmd('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd: host.cwd,
      signal,
      env: { PATH: host.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    });
    if (!stdout.includes('\uFFFD')) return stdout;
  } catch {
    if (signal.aborted) throw createRequestCanceledError();
  }
  refuse(
    'git',
    'Could not read the Git working tree. Run build in a Git checkout with UTF-8 filenames.',
  );
}

async function sourceIndex(host: HostEnvironment, signal: AbortSignal) {
  const root = (await git(host, signal, 'rev-parse', '--show-toplevel')).replace(/\r?\n$/, '');
  const repo = { ...host, cwd: root };
  const diff = ['diff', '--cached', '--name-only', '--no-renames', '-z'];
  const [index, changes] = await Promise.all([
    git(repo, signal, 'ls-files', '--stage', '-z'),
    git(repo, signal, ...diff, '--no-ext-diff', '--no-textconv'),
  ]);
  const tracked = new Map<string, IndexEntry>();
  for (const row of index.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    const file = row.slice(tab + 1);
    const [mode, oid, stage] = row.slice(0, tab).split(' ');
    if (mode === '160000') refuse('submodule', 'Build source contains a submodule:', file);
    if (!mode || !oid || stage !== '0') refuse('git', 'Resolve the Git conflict in', file);
    tracked.set(file, { mode, oid });
  }
  return { root, tracked, changed: new Set(changes.split('\0').filter(Boolean)) };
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
  return lstatSync(path.join(root, file), { throwIfNoEntry: false });
}

function blobHash(entry: IndexEntry | undefined, bytes: number) {
  return createHash(entry?.oid.length === 64 ? 'sha256' : 'sha1').update('blob ' + bytes + '\0');
}

async function stageFile(
  source: string,
  dest: string,
  file: string,
  entry: IndexEntry | undefined,
  stat: Stats,
  signal: AbortSignal,
) {
  const input = await fs.open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await input.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
      refuse('path', 'Source changed during staging:', file);
    await pipeline(
      input.createReadStream(),
      createWriteStream(dest, { flags: 'wx', mode: stat.mode & 0o755 }),
      { signal },
    );
  } finally {
    await input.close();
  }
  const { size: bytes } = await fs.stat(dest);
  if (
    bytes <= 1024 &&
    /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(await fs.readFile(dest, 'utf8'))
  )
    refuse('pointer', 'Run git lfs pull to replace the Git LFS pointer in', file);
  const hash = blobHash(entry, bytes);
  for await (const chunk of createReadStream(dest, { signal })) hash.update(chunk);
  const edited =
    !!entry &&
    (entry.oid !== hash.digest('hex') || entry.mode !== (stat.mode & 0o111 ? '100755' : '100644'));
  return { path: file, bytes, edited };
}

// Expand links one component at a time: normalizing ".." before expanding a link can hide an escape.
function stagedTarget(file: string, links: Map<string, string>, sourceDir: string) {
  const parts = file.split('/');
  const pending = [parts.pop()!];
  let hops = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.pop()) refuse('escape', 'Link points outside the repository:', file);
      continue;
    }
    const name = [...parts, part].join('/');
    const link = links.get(name);
    if (link) {
      if (++hops > 40) return false;
      pending.unshift(...link.split('/'));
    } else {
      const stat = lstatSync(path.join(sourceDir, name), { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || (pending.length && !stat.isDirectory())) return false;
      parts.push(part);
    }
  }
  return true;
}

async function readLink(root: string, file: string) {
  const source = path.join(root, file);
  const target = await fs.readlink(source);
  const relative = path.relative(root, path.resolve(path.dirname(source), target));
  if (target.includes('\\') || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative))
    refuse('escape', 'Link points outside the repository:', file);
  if (!path.isAbsolute(target)) return target;
  return path.relative(path.dirname(source), target) || '.';
}

async function stageSources(
  host: HostEnvironment,
  extra: string[],
  sourceDir: string,
  signal: AbortSignal,
) {
  const index = await sourceIndex(host, signal);
  const { root, tracked, changed } = index;
  const projectDir = path.relative(root, await fs.realpath(host.cwd)) || '.';
  const preview: Preview = { projectDir, files: [], omitted: [] };
  const named = new Set(extra);
  const links = new Map<string, string>();
  for (const file of new Set([...tracked.keys(), ...changed, ...named])) {
    signal.throwIfAborted();
    const entry = tracked.get(file);
    const stat = inspect(root, file);
    const target = stat?.isSymbolicLink() ? await readLink(root, file) : undefined;
    if (!named.has(file) && (!entry || !stat || secret.test(path.basename(file)))) {
      preview.omitted.push({ path: file, reason: entry && stat ? 'secret' : 'missing' });
      continue;
    }
    if (!stat || !(stat.isFile() || target)) refuse('path', 'Expected a working file:', file);
    const dest = path.join(sourceDir, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (target) {
      links.set(file, target);
      continue;
    }
    const source = path.join(root, file);
    const result = await stageFile(source, dest, file, entry, stat, signal);
    preview.files.push({ ...result, edited: changed.has(file) || result.edited });
  }
  await stageLinks(preview, links, sourceDir, index, signal);
  return preview;
}

async function stageLinks(
  preview: Preview,
  links: Map<string, string>,
  sourceDir: string,
  { tracked, changed }: Awaited<ReturnType<typeof sourceIndex>>,
  signal: AbortSignal,
) {
  for (const [file, target] of links) {
    signal.throwIfAborted();
    if (!stagedTarget(file, links, sourceDir)) {
      preview.omitted.push({ path: file, reason: 'target-omitted', target });
      continue;
    }
    await fs.symlink(target, path.join(sourceDir, file));
    const entry = tracked.get(file);
    const bytes = Buffer.byteLength(target);
    const edited =
      changed.has(file) ||
      (!!entry &&
        (entry.mode !== '120000' ||
          entry.oid !== blobHash(entry, bytes).update(target).digest('hex')));
    preview.files.push({ path: file, target, bytes, edited });
  }
}

export async function withBuildSource<T>(
  host: HostEnvironment,
  extra: string[],
  signal: AbortSignal,
  consume: (preview: Preview, sourceDir: string) => Promise<T>,
) {
  try {
    const sourceDir = await makeHostTemporaryDirectory('agent-device-build-');
    try {
      const preview = await stageSources(host, extra, sourceDir, signal);
      signal.throwIfAborted();
      return await consume(preview, sourceDir);
    } finally {
      await fs.rm(sourceDir, { recursive: true, force: true });
    }
  } catch (error) {
    if (signal.aborted) throw createRequestCanceledError();
    if (error instanceof AppError) throw error;
    throw new AppError(
      'COMMAND_FAILED',
      'Could not stage build source.',
      BUILD_REASONS.staging,
      error,
    );
  }
}
