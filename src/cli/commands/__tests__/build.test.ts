import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runCmdSync } from '@agent-device/host-kit/command';
import { mkdtempForTestSync, withCapturedStdoutAsync } from '@agent-device/test-kit';
import { isRequestCanceledError } from '@agent-device/kernel/errors';
import { runCli } from '../../../cli.ts';
import { withBuildSource } from '../build-source.ts';

afterEach(() => vi.restoreAllMocks());

function checkout(files: Record<string, string> = {}) {
  const cwd = mkdtempForTestSync('build-repo-');
  const env = { PATH: process.env.PATH, HOME: cwd, AGENT_DEVICE_HOME: path.join(cwd, '.state') };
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

test('marks index edits and uses the latest working bytes', async () => {
  const { git, write, host, controller } = checkout({ a: 'old', b: 'old' });
  write('a', 'new');
  write('b', 'new');
  git('add', '.');
  write('b', 'latest');
  await withBuildSource(host, [], controller.signal, async ({ files }, dir) => {
    assert.deepEqual(
      files.map((f) => f.edited),
      [true, true],
    );
    assert.equal(fs.readFileSync(path.join(dir, 'b'), 'utf8'), 'latest');
  });
});

test('tracked files still count when ignored', async () => {
  const { preview } = checkout({ '.gitignore': 'tracked\n', tracked: 't' });
  assert.deepEqual((await preview()).files.at(-1), { path: 'tracked', bytes: 1, edited: false });
});

test('untracked and ignored files require exact names', async () => {
  const { write, preview } = checkout({ '.gitignore': 'ignored\n' });
  write('ignored', 'i');
  write('untracked', 'u');
  assert.equal((await preview()).files.length, 1);
  assert.equal((await preview(['ignored', 'untracked'])).files.length, 3);
  await assert.rejects(preview(['../x']), {
    details: { reason: 'build_invalid_path', path: '../x' },
  });
});

test('excludes tracked secrets but keeps Google app configuration', async () => {
  const { preview } = checkout({
    '.env': 'fixture',
    'GoogleService-Info.plist': 'apple',
    'google-services.json': 'android',
  });
  assert.deepEqual(
    (await preview()).files.map((f) => f.path),
    ['GoogleService-Info.plist', 'google-services.json'],
  );
});

test('lists all tracked omissions and accepts only explicit overrides through the offline CLI', async () => {
  const { host, cwd, write } = checkout({ '.env.test': 'fixture', gone: 'x' });
  fs.unlinkSync(path.join(cwd, 'gone'));
  write('extra', 'x');
  const sendToDaemon = vi.fn();
  const env = { ...host.env, AGENT_DEVICE_SEND_FILE: '.env.test' };
  const run = (...args: string[]) =>
    withCapturedStdoutAsync(() => runCli(['build', ...args], { sendToDaemon }, { cwd, env }));
  const { data } = JSON.parse(await run('--json'));
  assert.deepEqual(data.files, []);
  assert.deepEqual(data.omitted, [
    { path: '.env.test', reason: 'secret' },
    { path: 'gone', reason: 'missing' },
  ]);
  const text = await run('--send-file', 'extra', '--send-file', '.env.test');
  assert.ok(text.includes('"extra" (1 byte)'));
  assert.ok(text.includes('".env.test" (7 bytes)'));
  assert.match(text, /Nothing sent or billed/);
  assert.equal(sendToDaemon.mock.calls.length, 0);
});

test('stages internal links and omits links to excluded files', async () => {
  const { host, cwd, git, controller } = checkout({ app: 'a', 'sign.key': 'fixture' });
  fs.mkdirSync(path.join(cwd, 'nested'));
  for (const [name, target] of [
    ['link', 'app'],
    ['chain', 'nested/alias'],
    ['nested/alias', '../app'],
    ['excluded', 'sign.key'],
  ] as const)
    fs.symlinkSync(target, path.join(cwd, name));
  git('add', '.');
  await withBuildSource(host, [], controller.signal, async ({ omitted }, dir) => {
    assert.equal(fs.readlinkSync(path.join(dir, 'nested/alias')), '../app');
    assert.equal(fs.readlinkSync(path.join(dir, 'link')), 'app');
    assert.equal(fs.readFileSync(path.join(dir, 'chain'), 'utf8'), 'a');
    assert.deepEqual(omitted, [
      { path: 'sign.key', reason: 'secret' },
      { path: 'excluded', reason: 'target-omitted', target: 'sign.key' },
    ]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['app', 'chain', 'link', 'nested']);
  });
});

test('refuses an escaping link and explicit paths through it', async () => {
  const { cwd, git, preview } = checkout();
  fs.symlinkSync('..', path.join(cwd, 'escape'));
  await assert.rejects(preview(['escape/file']), {
    details: { reason: 'build_invalid_path', path: 'escape/file' },
  });
  git('add', 'escape');
  await assert.rejects(preview(), { details: { reason: 'build_link_escape', path: 'escape' } });
});

test('a link can escape through another link followed by a parent component', async () => {
  const { cwd, git, preview } = checkout();
  fs.symlinkSync('.', path.join(cwd, 'alias'));
  fs.symlinkSync('alias/../outside', path.join(cwd, 'indirect'));
  git('add', '.');
  await assert.rejects(preview(), { details: { reason: 'build_link_escape', path: 'indirect' } });
});

test('rejects a submodule before copying', async () => {
  const { git, preview } = checkout();
  const head = git('rev-parse', 'HEAD').stdout.trim();
  git('update-index', '--add', '--cacheinfo', '160000', head, 'library');
  await assert.rejects(preview(), { details: { reason: 'build_submodule', path: 'library' } });
});

test('the preview describes staged bytes even when a working file changes during staging', async () => {
  const { host, cwd, write, controller } = checkout({ a: 'old', b: 'other' });
  write('a', 'new');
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
    assert.deepEqual(files[0], { path: 'a', bytes: 3, edited: true });
  });
  assert.equal(fs.existsSync(staged), false);
});

test.each(['failure', 'cancel'])('cleans the staging directory after %s', async (outcome) => {
  const { preview, controller } = checkout({
    asset:
      'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 100\n',
  });
  const create = fs.promises.mkdtemp;
  let staged = '';
  vi.spyOn(fs.promises, 'mkdtemp').mockImplementation(async (prefix) => {
    staged = await create(prefix);
    if (outcome === 'cancel') controller.abort();
    return staged;
  });
  if (outcome === 'cancel') await assert.rejects(preview(), isRequestCanceledError);
  else
    await assert.rejects(preview(), {
      message: /git lfs pull/,
      details: { reason: 'build_lfs_pointer', path: 'asset' },
    });
  assert.ok(staged && !fs.existsSync(staged));
});
