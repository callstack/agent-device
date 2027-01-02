import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as commands from '@agent-device/host-kit/command';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import { mkdtempForTestSync, withCapturedStderrAsync } from '@agent-device/test-kit';
import { withBuildSource } from '../build-source.ts';
import { buildHost, checkout } from './build.fixtures.ts';

afterEach(() => vi.restoreAllMocks());

test('build hosts copy a clean repository without repeating Git setup', () => {
  const git = vi.spyOn(commands, 'runCmdSync');
  const first = buildHost();
  fs.writeFileSync(path.join(first.cwd, 'app'), 'changed');
  commands.runCmdSync('git', ['rm', '--cached', 'app'], first);
  fs.writeFileSync(path.join(first.env.HOME, 'marker'), 'private');

  git.mockClear();
  const second = buildHost();
  expect(git).not.toHaveBeenCalled();
  assert.equal(fs.readFileSync(path.join(second.cwd, 'app'), 'utf8'), 'source');
  assert.equal(fs.existsSync(path.join(second.env.HOME, 'marker')), false);
  assert.equal(commands.runCmdSync('git', ['ls-files', 'app'], second).stdout.trim(), 'app');
  assert.equal(commands.runCmdSync('git', ['status', '--porcelain'], second).stdout, '');
});

test('keeps ignored tracked Xcode settings without marking clean CRLF conversions edited', async () => {
  const { git, preview } = checkout({
    '.gitignore': '*.xcconfig\n',
    '.gitattributes': '*.xcconfig text eol=crlf\n',
    'Debug.xcconfig': 'a\r\n',
  });
  assert.equal(git('status', '--porcelain').stdout, '');
  const settings = (await preview()).files.at(-1);
  assert.deepEqual(settings, { path: 'Debug.xcconfig', bytes: 3, edited: false });
});

test('refuses incomplete Git attribute records', async () => {
  const { preview } = checkout({ app: 'source' });
  await withCommandExecutorOverride(
    (_, args) => {
      if (args.includes('check-attr'))
        return Promise.resolve({ stdout: 'app\0filter\0', stderr: '', exitCode: 0 });
    },
    () => assert.rejects(preview(), { details: { reason: 'build_git_unavailable' } }),
  );
});

test('excludes files with global ident attributes and tracked secrets but keeps Google app configuration', async () => {
  const config = { 'GoogleService-Info.plist': 'apple', 'google-services.json': 'android' };
  const secrets = { id_ecdsa: 'x', '.envrc': 'x', 'prod.env': 'x', 'credentials.json': 'x' };
  const { host, write, preview } = checkout({ ...secrets, ...config, app: '$Id$' });
  write('.git/config-global', '[core]\n attributesFile = ~/attributes\n');
  write('.git/attributes', 'app ident\n');
  Object.assign(host.env, { GIT_CONFIG_GLOBAL: path.join(host.env.HOME, 'config-global') });
  const names = (await preview()).files.map((f) => f.path);
  assert.deepEqual(names, Object.keys(config));
});

test.each(['--skip-worktree', '--assume-unchanged', 'clean filter'])(
  'omits edits hidden by %s',
  async (flag) => {
    const { git, host, write, controller, preview } = checkout({ 'config.js': 'default\n' });
    const value = 'default\nfake local key\n';
    write('config.js', value);
    if (flag === 'clean filter') {
      write('.git/info/attributes', 'config.js filter=local\n');
      git('config', 'filter.local.clean', 'sed "/^fake local key$/d"');
      git('add', 'config.js');
    } else git('update-index', flag, 'config.js');
    assert.equal(git('status', '--porcelain').stdout, '');
    await withBuildSource(host, [], controller.signal, async ({ omitted }, dir) => {
      assert.deepEqual(fs.readdirSync(dir), []);
      assert.deepEqual(omitted, [{ path: 'config.js', reason: 'hidden-edits' }]);
    });
    const { files } = await preview(['config.js']);
    assert.deepEqual(files, [{ path: 'config.js', bytes: value.length, edited: true }]);
  },
);

function sourceChanged(path: string) {
  return { details: { reason: 'build_source_changed', retriable: true, path } };
}

test('stages internal links and omits links to excluded files', async () => {
  const { host, cwd, git, controller, preview } = checkout({ app: 'a', 'sign.key': 'fixture' });
  for (const dir of ['nested', 'empty']) fs.mkdirSync(path.join(cwd, dir));
  const links = {
    '.env': '../outside',
    chain: 'nested/a',
    'nested/a': '../app',
    alias: 'empty',
    'empty/x': '../sign.key',
    loop: 'loop',
  };
  for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(cwd, name));
  git('add', '.');
  const mkdir = vi.spyOn(fs.promises, 'mkdir');
  const copy = vi.spyOn(fs.promises, 'copyFile');
  const symlink = vi.spyOn(fs.promises, 'symlink');
  await withBuildSource(host, [], controller.signal, async ({ omitted }, dir) => {
    const firstLink = symlink.mock.invocationCallOrder[0]!;
    expect(mkdir.mock.invocationCallOrder.at(-1)).toBeLessThan(firstLink);
    expect(copy.mock.invocationCallOrder.at(-1)).toBeLessThan(firstLink);
    assert.equal(fs.readlinkSync(path.join(dir, 'nested/a')), '../app');
    assert.equal(fs.readFileSync(path.join(dir, 'chain'), 'utf8'), 'a');
    assert.deepEqual(omitted, [
      { path: '.env', reason: 'secret' },
      { path: 'sign.key', reason: 'secret' },
      { path: 'empty/x', reason: 'target-omitted', target: '../sign.key' },
      { path: 'loop', reason: 'target-omitted', target: 'loop' },
      { path: 'alias', reason: 'target-omitted', target: 'empty' },
    ]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['app', 'chain', 'nested']);
  });
  const readlink = fs.promises.readlink;
  vi.spyOn(fs.promises, 'readlink').mockImplementationOnce(async (file) => {
    fs.unlinkSync(file);
    return readlink(file);
  });
  await assert.rejects(preview(), sourceChanged('alias'));
});

test.each(['..', 'alias/..'])('refuses links outside the tree through %s', async (target) => {
  const { cwd, git, preview } = checkout();
  fs.symlinkSync('.', path.join(cwd, 'alias'));
  fs.symlinkSync(target, path.join(cwd, 'escape'));
  await assert.rejects(preview(['escape/file']), {
    details: { reason: 'build_invalid_path', path: 'escape/file' },
  });
  git('add', '.');
  await assert.rejects(preview(), { details: { reason: 'build_link_escape', path: 'escape' } });
});

test('rejects a submodule before copying', async () => {
  const { git, preview } = checkout();
  const head = git('rev-parse', 'HEAD').stdout.trim();
  git('update-index', '--add', '--cacheinfo', '160000', head, 'library');
  await assert.rejects(preview(), { details: { reason: 'build_submodule', path: 'library' } });
});

test.each(['saved', 'reverted', 'modified', 'deleted'])(
  'can retry a file %s during staging',
  async (change) => {
    const { write, cwd, preview } = checkout({ a: 'first', b: 'old' });
    if (change === 'saved') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    if (change === 'reverted') write('b', 'new');
    // Keep the two writes in distinct timestamp ticks even on coarse filesystems.
    fs.utimesSync(path.join(cwd, 'b'), 1, 1);
    const copy = fs.promises.copyFile;
    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
      if (change === 'deleted') fs.unlinkSync(path.join(cwd, 'a'));
      else if (change === 'modified') write('a', 'updated');
      else write('b', change === 'saved' ? 'new' : 'old');
      await copy(...args);
    });
    const file = change === 'saved' || change === 'reverted' ? 'b' : 'a';
    await assert.rejects(preview(), sourceChanged(file));
  },
);

test('can retry when a parent becomes a regular file during the copy', async () => {
  const { cwd, git, write, preview } = checkout();
  const parent = path.join(cwd, 'sub');
  fs.mkdirSync(parent);
  write('sub/b', 'source');
  git('add', 'sub/b');
  const copy = fs.promises.copyFile;
  vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
    await copy(...args);
    fs.renameSync(parent, parent + '.moved');
    write('sub', 'replacement');
  });
  await assert.rejects(preview(), sourceChanged('sub/b'));
});

test('refuses a parent replaced by a link to the moved directory during staging', async () => {
  const { cwd, git, write, preview } = checkout({ a: 'first' });
  const parent = path.join(cwd, 'sub');
  const moved = path.join(mkdtempForTestSync('build-outside-'), 'sub');
  fs.mkdirSync(parent);
  write('sub/b', 'second');
  git('add', 'sub/b');
  const copy = fs.promises.copyFile;
  const copies = vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
    fs.renameSync(parent, moved);
    fs.symlinkSync(moved, parent, 'dir');
    await copy(...args);
  });
  await assert.rejects(preview(), { details: { reason: 'build_invalid_path', path: 'sub/b' } });
  expect(copies).toHaveBeenCalledOnce();
});

test('rejects a link retargeted while it is staged', async () => {
  const { cwd, git, preview } = checkout({ a: 'first', b: 'second' });
  const link = path.join(cwd, 'link');
  fs.symlinkSync('a', link);
  git('add', 'link');
  vi.spyOn(fs.promises, 'readlink').mockImplementationOnce(async () => {
    const target = fs.readlinkSync(link);
    fs.symlinkSync('b', link + '.new');
    fs.renameSync(link + '.new', link);
    return target;
  });
  await assert.rejects(preview(), sourceChanged('link'));
});

test('shares private directory creation and stages bounded batches in index order', async () => {
  const { cwd, git, write, preview } = checkout();
  const names = Array.from({ length: 10 }, (_, i) => 'sub/' + i);
  fs.mkdirSync(path.join(cwd, 'sub'));
  for (const name of names) write(name, name);
  git('add', 'sub');
  const mkdir = vi.spyOn(fs.promises, 'mkdir');
  const copy = fs.promises.copyFile;
  const siblingsDone = Promise.withResolvers<void>();
  let completed = 0;
  let active = 0;
  let peak = 0;
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args) => {
    peak = Math.max(peak, ++active);
    if (path.basename(String(args[0])) === '0') await siblingsDone.promise;
    await copy(...args);
    active--;
    if (++completed === 3) siblingsDone.resolve();
  });
  assert.deepEqual(
    (await preview()).files.map((file) => file.path),
    names,
  );
  expect(mkdir.mock.calls.filter(([dir]) => path.basename(String(dir)) === 'sub')).toHaveLength(1);
  assert.equal(peak, 4);
});

test('cancellation drains the current copies and prevents the next batch', async () => {
  const { preview, controller } = checkout({ a: 'a', b: 'b', c: 'c', d: 'd', e: 'e' });
  const copy = fs.promises.copyFile;
  let completed = 0;
  const copies = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args) => {
    await copy(...args);
    completed++;
    controller.abort();
  });
  const remove = fs.promises.rm;
  let completedAtCleanup = 0;
  vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async (...args) => {
    completedAtCleanup = completed;
    await remove(...args);
  });
  await expect(preview()).rejects.toMatchObject({ details: { reason: 'request_canceled' } });
  expect(copies).toHaveBeenCalledTimes(4);
  assert.equal(completedAtCleanup, 4);
});

test('drains copies and reports the first source error even if a later copy fails first', async () => {
  const { preview } = checkout({ a: 'version https://git-lfs.github.com/spec/v1\n', b: 'b' });
  const copy = fs.promises.copyFile;
  const failed = Promise.withResolvers<void>();
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args) => {
    if (path.basename(String(args[0])) === 'b') {
      failed.resolve();
      throw new Error('copy failed');
    }
    await failed.promise;
    await copy(...args);
  });
  await assert.rejects(preview(), { details: { reason: 'build_lfs_pointer', path: 'a' } });
});

test('a later save to an already copied file leaves the staged bytes and preview unchanged', async () => {
  const { host, write, controller, git } = checkout({ a: 'old' });
  fs.symlinkSync('a', path.join(host.cwd, 'link'));
  git('add', 'link');
  const symlink = fs.promises.symlink;
  vi.spyOn(fs.promises, 'symlink').mockImplementationOnce(async (...args) => {
    write('a', 'new');
    await symlink(...args);
  });
  await withBuildSource(host, [], controller.signal, async ({ files }, dir) => {
    assert.equal(fs.readFileSync(path.join(host.cwd, 'a'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(dir, 'a'), 'utf8'), 'old');
    assert.deepEqual(files[0], { path: 'a', bytes: 3, edited: false });
  });
});

test.each([true, false])(
  'warns without replacing the callback outcome (success=%s)',
  async (success) => {
    const { host, controller } = checkout();
    const failure = new Error('consumer failed');
    let staged = '';
    const warning = await withCapturedStderrAsync(async () => {
      const result = withBuildSource(host, [], controller.signal, async (_, dir) => {
        staged = dir;
        vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('cleanup failed'));
        if (!success) throw failure;
        return 'done';
      });
      if (success) assert.equal(await result, 'done');
      else await expect(result).rejects.toBe(failure);
    });
    const root = path.dirname(staged);
    assert.equal(path.basename(staged), 'source');
    fs.rmSync(root, { recursive: true });
    assert.ok(warning.includes(root));
  },
);

test('stages and marks both indexed and unstaged edits', async () => {
  const { host, git, write, controller } = checkout({ a: 'old', b: 'other' });
  write('a', 'new');
  git('add', 'a');
  write('b', 'latest');

  let staged = '';
  await withBuildSource(host, [], controller.signal, async ({ files }, dir) => {
    staged = dir;
    assert.equal(fs.readFileSync(path.join(dir, 'a'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(dir, 'b'), 'utf8'), 'latest');
    assert.deepEqual(files, [
      { path: 'a', bytes: 3, edited: true },
      { path: 'b', bytes: 6, edited: true },
    ]);
  });
  assert.equal(fs.existsSync(staged), false);
});
