import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runCmdSync } from '@agent-device/host-kit/command';
import {
  mkdtempForTestSync,
  withCapturedStderrAsync,
  withCapturedStdoutAsync,
} from '@agent-device/test-kit';
import { runCli } from '../../../cli.ts';
import { withBuildSource } from '../build-source.ts';

afterEach(() => vi.restoreAllMocks());

function checkout(files: Record<string, string> = {}) {
  const cwd = mkdtempForTestSync('build-repo-');
  const home = path.join(cwd, '.git');
  const env = { PATH: process.env.PATH, HOME: home, AGENT_DEVICE_HOME: home };
  const git = (...args: string[]) => runCmdSync('git', args, { cwd, env });
  const write = (file: string, data: string) => fs.writeFileSync(path.join(cwd, file), data);
  git('init', '-q');
  for (const [name, bytes] of Object.entries(files)) write(name, bytes);
  git('add', '-f', '.');
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  git(...author, 'commit', '--allow-empty', '-qm', 'initial');
  const controller = new AbortController();
  const host = { cwd, env };
  const preview = (extra: string[] = []) =>
    withBuildSource(host, extra, controller.signal, async (data) => data);
  return { host, git, write, preview, controller, cwd };
}

test.skipIf(process.platform === 'win32')(
  'keeps a trailing carriage return in the Git root',
  async () => {
    const { host, git, preview } = checkout();
    git('init', '-q', 'nested\r');
    host.cwd = path.join(host.cwd, 'nested\r');
    assert.equal((await preview()).projectDir, '.');
  },
);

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

test('excludes tracked secrets but keeps Google app configuration', async () => {
  const config = { 'GoogleService-Info.plist': 'apple', 'google-services.json': 'android' };
  const secrets = { id_ecdsa: 'x', '.envrc': 'x', 'prod.env': 'x', 'credentials.json': 'x' };
  const { preview } = checkout({ ...secrets, ...config });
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

test('lists all tracked omissions and accepts only explicit overrides through the offline CLI', async () => {
  const tracked = {
    '.env.test': 'fixture',
    '.npmrc': 'fixture',
    gone: 'x',
    cached: 'c',
    local: 'l',
    clean: 'c',
    edited: 'e',
  };
  const { host, cwd, write, git, preview } = checkout(tracked);
  git('rm', '--cached', 'cached');
  git('update-index', '--skip-worktree', '.npmrc', 'gone', 'local');
  git('config', '--global', 'core.excludesFile', '~/build-ignore');
  write('.git/build-ignore', 'ignored\n');
  write('ignored', 'i');
  fs.unlinkSync(path.join(cwd, 'gone'));
  write('extra', 'x');
  write('edited', 'new');
  const sendToDaemon = vi.fn();
  const env = { ...host.env, AGENT_DEVICE_SEND_FILE: '.env.test', GIT_DIR: 'wrong' };
  const run = (...args: string[]) =>
    withCapturedStdoutAsync(() => runCli(['build', ...args], { sendToDaemon }, { cwd, env }));
  const { data } = JSON.parse(await run('--json'));
  assert.deepEqual(
    data.files.map((f: { path: string }) => f.path),
    ['clean', 'edited'],
  );
  assert.deepEqual(data.untracked, ['cached', 'extra']);
  assert.deepEqual(data.omitted, [
    { path: '.env.test', reason: 'secret' },
    { path: '.npmrc', reason: 'secret' },
    { path: 'gone', reason: 'missing' },
    { path: 'local', reason: 'hidden-edits' },
  ]);
  const summary = await run();
  assert.doesNotMatch(summary, /"clean"/);
  assert.match(summary, /"edited".*\[edited\]/);
  assert.match(summary, /2 files, 4 bytes.*--json/);
  assert.match(summary, /Untracked files omitted: 2/);
  assert.match(summary, /registry token.*node-linker.*--send-file \.npmrc/);
  assert.match(summary, /sensitive files.*--send-file/);
  assert.match(summary, /filter.*skip-worktree.*assume-unchanged.*--send-file/);
  const text = await run('--send-file', '.env.test', '--send-file', 'ignored');
  assert.ok(text.includes('"ignored" (1 byte)'));
  assert.deepEqual((await preview(['extra'])).untracked, ['cached']);
  assert.ok(text.includes('".env.test" (7 bytes)'));
  assert.match(text, /Nothing sent or billed/);
  assert.equal(sendToDaemon.mock.calls.length, 0);
  await assert.rejects(preview(['../x']), {
    details: { reason: 'build_invalid_path', path: '../x' },
  });
});

test('stages internal links and omits links to excluded files', async () => {
  const { host, cwd, git, controller } = checkout({ app: 'a', 'sign.key': 'fixture' });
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
  await withBuildSource(host, [], controller.signal, async ({ omitted }, dir) => {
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

test('refuses a clean file saved after Git status and before its copy', async () => {
  const { write, preview } = checkout({ a: 'first', b: 'old' });
  const mkdir = fs.promises.mkdir;
  vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (dir, options) => {
    if (!fs.existsSync(path.join(String(dir), 'a'))) write('b', 'new');
    return mkdir(dir, options);
  });
  await assert.rejects(preview(), { details: { reason: 'build_source_changed', path: 'b' } });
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
    fs.rmSync(staged, { recursive: true });
    assert.ok(warning.includes(staged));
  },
);

test('the preview describes staged bytes even when a working file changes during staging', async () => {
  const { host, cwd, git, write, controller } = checkout({ a: 'old', b: 'other' });
  write('a', 'new');
  git('add', 'a');
  write('b', 'latest');
  const mkdir = fs.promises.mkdir;
  vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (dir, options) => {
    if (fs.existsSync(path.join(String(dir), 'a'))) write('a', 'changed again');
    return mkdir(dir, options);
  });
  let staged = '';
  await withBuildSource(host, [], controller.signal, async ({ files }, dir) => {
    staged = dir;
    assert.equal(fs.readFileSync(path.join(cwd, 'a'), 'utf8'), 'changed again');
    assert.equal(fs.readFileSync(path.join(dir, 'a'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(dir, 'b'), 'utf8'), 'latest');
    assert.deepEqual(files, [
      { path: 'a', bytes: 3, edited: true },
      { path: 'b', bytes: 6, edited: true },
    ]);
  });
  assert.equal(fs.existsSync(staged), false);
});

test.each(['failure', 'cancel'])('cleans the staging directory after %s', async (outcome) => {
  const { preview, controller, write } = checkout({
    asset:
      'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 100\n',
  });
  write('.git/info/attributes', 'asset filter=lfs\n');
  const create = fs.promises.mkdtemp;
  let staged = '';
  vi.spyOn(fs.promises, 'mkdtemp').mockImplementation(async (prefix) => {
    staged = await create(prefix);
    if (outcome === 'cancel') controller.abort();
    return staged;
  });
  if (outcome === 'cancel')
    await expect(preview()).rejects.toHaveProperty('details.reason', 'request_canceled');
  else
    await assert.rejects(preview(), {
      message: /git lfs pull/,
      details: { reason: 'build_lfs_pointer', path: 'asset' },
    });
  assert.ok(staged && !fs.existsSync(staged));
});
