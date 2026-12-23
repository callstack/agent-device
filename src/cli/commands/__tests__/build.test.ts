import { gzipSync } from 'node:zlib';
import { createAgentDeviceClient } from '@agent-device/client';
import { writeTarFixture } from '@agent-device/host-kit/archive-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runCmd, runCmdSync } from '@agent-device/host-kit/command';
import {
  mkdtempForTestSync,
  pluginSource,
  selectPlugin,
  withCapturedStderrAsync,
  withCapturedStdoutAsync,
} from '@agent-device/test-kit';
import * as store from '@agent-device/plugins/store';
import type { BuildSupport } from '@agent-device/plugins/contract';
import type { AppError } from '@agent-device/kernel/errors';
import limrun from '@agent-device/limrun';
import { approvedBuild } from '../build-run.ts';
import { runBuild } from '../build.ts';
import { parseArgs } from '../../parser/args.ts';
import { runCli } from '../../../cli.ts';
import { withBuildSource } from '../build-source.ts';

vi.mock('@limrun/api', () => ({
  default: class {
    constructor() {
      assert.fail('unexpected vendor client');
    }
  },
}));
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

test('lists all tracked omissions and accepts only explicit overrides through the offline CLI', async () => {
  const secrets = { '.env.test': 'fixture', '.npmrc': 'fixture' };
  const tracked = { ...secrets, gone: 'x', cached: 'c', local: 'l', clean: 'c', edited: 'e' };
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
  const env = {
    ...host.env,
    AGENT_DEVICE_SEND_FILE: '.env.test',
    AGENT_DEVICE_SEND_SOURCE: 'true',
    GIT_DIR: 'wrong',
  };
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
  const summary = await run(
    '--builder',
    'fake',
    '--platform',
    'ios',
    '--scheme',
    'Demo',
    '--max-build-minutes',
    '5',
  );
  assert.match(summary, /Would send 2 files, 4 bytes to fake/);
  assert.match(summary, /file names only/);
  assert.doesNotMatch(summary, /"clean"|"gone"/);
  assert.match(summary, /Omitted 1 \(missing\)/);
  assert.match(summary, /"edited".*\[edited\]/);
  assert.match(summary, /2 files, 4 bytes.*--json/);
  assert.match(summary, /Untracked files omitted: 2/);
  assert.match(summary, /registry token.*node-linker.*--send-file \.npmrc/);
  assert.match(summary, /sensitive files.*--send-file/);
  assert.match(summary, /filter.*skip-worktree.*assume-unchanged.*--send-file/);
  const text = await run('--send-file', '.env.test', '--send-file', 'ignored');
  assert.ok(text.includes('"ignored" (1 byte) [edited]'));
  assert.deepEqual((await preview(['extra'])).untracked, ['cached']);
  assert.ok(text.includes('".env.test" (7 bytes)'));
  assert.match(text, /Nothing sent or billed/);
  assert.equal(sendToDaemon.mock.calls.length, 0);
  await assert.rejects(preview(['../x']), {
    details: { reason: 'build_invalid_path', path: '../x' },
  });
});

test('limits text omissions and keeps every path in JSON', async () => {
  const { host, preview } = checkout(
    Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key${i}.pem`, 'x'])),
  );
  const text = await withCapturedStdoutAsync(() =>
    runCli(['build'], { sendToDaemon: vi.fn() }, host),
  );
  assert.equal(text.match(/\.pem/g)?.length, 20);
  assert.equal((await preview()).omitted.length, 25);
});

const approvalArgs = [
  'build',
  '--builder',
  'fake',
  '--platform',
  'ios',
  '--max-build-minutes',
  '5',
  '--build-key-env',
  'FIXTURE',
  '--send-source',
  '--session',
  'demo',
  '--udid',
  'sim',
];
const approval = parseArgs(approvalArgs).flags;

function fakeBuilder(run: BuildSupport['run']) {
  vi.spyOn(store, 'storePluginCandidates').mockResolvedValue([
    {
      source: 'store',
      load: () => ({
        apiVersion: 3,
        contributes: [
          {
            kind: 'provider',
            provider: 'fake',
            credentials: { variables: [] },
            build: { run },
            setup: () => assert.fail('device setup'),
          },
        ],
      }),
    },
  ]);
  const { host } = checkout({ app: 'source', '.env': 'omitted' });
  return { ...host, env: { ...host.env, FIXTURE: 'fixture-value', DEVICE: 'unrelated' } };
}

const id = 'org.example.Demo';
const device = {
  platform: 'ios',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  id: 'sim',
  booted: true,
};

function openReply(scenario: string) {
  return {
    ...device,
    device: device.name,
    appBundleId: id,
    snapshot:
      scenario === 'missing snapshot'
        ? undefined
        : { nodes: [], targetActivation: scenario === 'activation' || undefined },
    initialSnapshotError:
      scenario === 'capture' ? { code: 'COMMAND_FAILED', message: 'capture' } : undefined,
    targetActivation: scenario === 'top activation' || undefined,
  };
}

function capabilitiesReply(scenario: string) {
  if (scenario === 'missing') throw new Error('device missing');
  return {
    device: {
      ...device,
      booted: scenario !== 'stopped',
      kind: scenario === 'physical' ? 'device' : 'simulator',
    },
    availableCommands: scenario === 'unsupported' ? [] : ['install'],
  };
}

function fakeDevice(scenario = '') {
  const calls: string[] = [];
  const sendToDaemon = vi.fn(
    async ({
      command,
      positionals,
      session,
      flags,
    }: {
      command: string;
      positionals?: string[];
      session?: string;
      flags?: { udid?: string };
    }) => {
      calls.push(command);
      assert.equal(session, 'demo');
      assert.equal(flags?.udid, 'sim');
      const ok = (data: Record<string, unknown>) => ({ ok: true as const, data });
      if (command === 'capabilities') return ok(capabilitiesReply(scenario));
      if (command === 'install') {
        if (scenario === 'install') throw new Error('could not install');
        const appPath = positionals?.at(-1);
        assert.ok(appPath?.endsWith('Demo.app') && fs.existsSync(path.join(appPath, 'Info.plist')));
        return ok({
          platform: 'ios',
          app: id,
          appPath,
          bundleId: id,
          launchTarget: scenario === 'wrong install' ? 'other' : id,
        });
      }
      if (command === 'open') {
        assert.equal(positionals?.[0], id);
        return ok(openReply(scenario));
      }
      assert.equal(command, 'appstate');
      return ok({
        platform: 'ios',
        appBundleId: scenario === 'other app' ? 'other' : id,
        source: scenario === 'session' ? 'session' : 'runner',
        state: scenario === 'background' ? 'runningBackground' : 'runningForeground',
      });
    },
  );
  return { calls, sendToDaemon, client: createAgentDeviceClient({}, { transport: sendToDaemon }) };
}

async function artifact(outDir: string, scenario = '') {
  const file = path.join(outDir, 'wrong.zip');
  const platform = scenario === 'iphone' ? 'iphoneos' : 'iphonesimulator';
  const data = `<plist><dict><key>CFBundleIdentifier</key><string>${id}</string><key>DTPlatformName</key><string>${platform}</string></dict></plist>`;
  const names = ['Demo.app/Info.plist'];
  if (scenario === 'unsafe') names.push('../outside');
  if (scenario === 'ambiguous') names.push('Other.app/Info.plist');
  await writeTarFixture(
    file,
    names.map((name) => ({ header: { name }, data })),
  );
  if (scenario !== 'wrong format') fs.writeFileSync(file, gzipSync(fs.readFileSync(file)));
  return { artifactPath: file };
}

function captureArchive() {
  const rename = fs.promises.rename;
  let archive = '';
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === 'app.tar.gz') archive = String(to);
    return rename(from, to);
  });
  return () => {
    assert.ok(archive);
    return archive;
  };
}

test.each([
  [true, true],
  [false, true],
  [false, false],
])('runs the approved CLI on the selected simulator (ended=%s, json=%s)', async (ended, json) => {
  const { calls, sendToDaemon } = fakeDevice();
  const archive = captureArchive();
  const host = fakeBuilder(async (request, ctx) => {
    assert.deepEqual(calls, ['capabilities']);
    assert.equal(request.target, undefined);
    assert.equal(request.maxMinutes, 5);
    assert.deepEqual(ctx.env, { AGENT_DEVICE_BUILD_KEY: 'fixture-value' });
    assert.deepEqual(fs.readdirSync(request.sourceDir), ['app']);
    ctx.started({ id: 'queued' });
    ctx.log('retained app ' + ctx.env.AGENT_DEVICE_BUILD_KEY);
    if (ended) ctx.ended();
    return artifact(request.outDir);
  });
  const log = await withCapturedStderrAsync(async () => {
    const text = await withCapturedStdoutAsync(() =>
      runCli(json ? [...approvalArgs, '--json'] : approvalArgs, { sendToDaemon }, host),
    );
    if (!json) return assert.match(text, /confirmed org.example.Demo in demo/);
    const { data } = JSON.parse(text);
    expect(data).toMatchObject({
      stage: 'confirmed',
      session: 'demo',
      bundleId: id,
      job: { id: 'queued', state: ended ? 'ended' : 'running' },
    });
    if (!ended)
      assert.equal(
        data.warning,
        `Build ${data.buildId}. Job queued may still be running. It stops after at most 5 minutes.`,
      );
    assert.doesNotMatch(text, /failed|fixture-value/);
  });
  assert.match(log, /file names only.*\nBuild .*\nJob queued\nretained app \[redacted\]/);
  if (!ended) assert.match(log, /Build .* Job queued may still be running/);
  assert.doesNotMatch(log, /fixture-value|failed/);
  assert.deepEqual(calls, ['capabilities', 'install', 'open', 'appstate']);
  assert.ok(!fs.existsSync(path.dirname(archive())));
});

test.each([
  ...['unsafe', 'ambiguous', 'iphone', 'wrong format'].map((name) => [
    name,
    'build_invalid_artifact',
    'built',
  ]),
  ...['install', 'wrong install'].map((name) => [name, 'build_install_failed', 'built']),
  ...['capture', 'missing snapshot', 'activation', 'top activation'].map((name) => [
    name,
    'build_open_unconfirmed',
    'installed',
  ]),
  ...['session', 'other app', 'background'].map((name) => [
    name,
    'build_foreground_unconfirmed',
    'installed',
  ]),
])('stops at the last verified step for %s', async (scenario, reason, stage) => {
  const { calls, client } = fakeDevice(scenario);
  const archive = captureArchive();
  let output = '';
  const host = fakeBuilder(async (request, ctx) => {
    ctx.started({ id: 'job' });
    ctx.ended();
    output = request.outDir;
    fs.mkdirSync(path.join(output, 'sync'));
    return artifact(output, scenario);
  });
  await withCapturedStderrAsync(async () => {
    await assert.rejects(runBuild(host, approval, client), (error: AppError) => {
      expect(error.details).toMatchObject({ reason, stage });
      if (reason === 'build_invalid_artifact') {
        assert.equal(error.details?.artifactPath, undefined);
        assert.doesNotMatch(error.message, /agent-device install/);
        assert.deepEqual(calls, ['capabilities']);
        if (scenario === 'iphone') assert.ok(!fs.existsSync(path.dirname(archive())));
      } else {
        const file = archive();
        const dir = path.dirname(file);
        try {
          assert.equal(error.details?.artifactPath, file);
          assert.deepEqual(fs.readdirSync(dir), ['app.tar.gz']);
          assert.ok(error.message.includes(file));
          assert.equal(
            error.details?.hint,
            `agent-device install ${file} --platform ios --udid sim --session demo`,
          );
        } finally {
          fs.rmSync(dir, { recursive: true });
        }
      }
      return true;
    });
  });
  assert.ok(!fs.existsSync(output));
});

test.each(['lost', 'download', 'duplicate start', 'early end'])(
  'reports %s and omitted paths',
  async (scenario) => {
    const host = fakeBuilder(async (_, ctx) => {
      if (scenario === 'lost') throw new Error('lost');
      if (scenario === 'early end') ctx.ended();
      ctx.started({ id: 'remote' });
      if (scenario === 'duplicate start') ctx.started({ id: 'other' });
      ctx.ended();
      throw new Error('download fixture-value' + 'x'.repeat(9000));
    });
    const { client, calls } = fakeDevice();
    const log = await withCapturedStderrAsync(async () => {
      await expect(runBuild(host, approval, client)).rejects.toMatchObject({
        message:
          scenario === 'download'
            ? expect.stringMatching(/download \[redacted\].*\.env/)
            : expect.stringMatching(/It stops after at most 5 minutes\..*\.env/),
        ...(scenario === 'download' && {
          cause: { message: expect.stringMatching(/^download \[redacted\]x{4000,4096}$/) },
        }),
        details: {
          reason: scenario === 'download' ? 'build_run_failed' : 'build_end_unconfirmed',
          buildId: expect.any(String),
        },
      });
    });
    assert.match(log, /Build /);
    assert.doesNotMatch(log, /fixture-value/);
    assert.deepEqual(calls, ['capabilities']);
  },
);

test('reports the load error for a broken plugin', async () => {
  const { host } = checkout();
  vi.spyOn(store, 'storePluginCandidates').mockResolvedValue([
    {
      source: 'store',
      declaredClaims: [{ kind: 'provider', id: 'fake' }],
      load: () => {
        throw new Error('broken module');
      },
    },
  ]);
  await expect(
    runBuild(
      { ...host, env: { ...host.env, FIXTURE: 'fixture-value' } },
      approval,
      fakeDevice().client,
    ),
  ).rejects.toMatchObject({
    details: { reason: 'build_plugin_load_failed', pluginReason: 'plugin_load_failed' },
    cause: expect.any(Error),
  });
});

test('refuses another platform before reading the working tree', async () => {
  await expect(
    runBuild({ cwd: 'nonexistent', env: {} }, { ...approval, platform: 'android' }, null),
  ).rejects.toHaveProperty('details.reason', 'build_invalid_options');
});

test('reports definite refusal separately from a lost reply', async () => {
  const host = fakeBuilder(limrun().contributes[0]!.build!.run);
  await withCapturedStderrAsync(async () => {
    await expect(runBuild(host, approval, fakeDevice().client)).rejects.toMatchObject({
      message: expect.stringMatching(/^No build was started. Limrun requires an iOS scheme/),
      details: {
        reason: 'build_not_started',
        pluginReason: 'limrun_build_unsupported',
        dispatched: 'no',
      },
    });
  });
});

test('bounds cancellation but keeps both directories until the builder settles', async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<never>();
  let dirs: string[] = [];
  const host = fakeBuilder(async (request, ctx) => {
    dirs = [request.sourceDir, request.outDir];
    ctx.started({ id: 'stuck' });
    controller.abort();
    return pending.promise;
  });
  const log = await withCapturedStderrAsync(async () => {
    const result = withBuildSource(host, [], controller.signal, async (preview, dir, cleanup) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return approvedBuild(
        approval,
        host.env,
        preview,
        dir,
        controller.signal,
        fakeDevice().client,
        'approved',
        cleanup,
      );
    });
    try {
      const checked = expect(result).rejects.toMatchObject({
        message: expect.stringContaining('stuck may still be running'),
        details: { reason: 'build_end_unconfirmed', job: { state: 'running', id: 'stuck' } },
      });
      await vi.waitFor(() => assert.ok(controller.signal.aborted));
      await vi.advanceTimersByTimeAsync(3100);
      await checked;
    } finally {
      vi.useRealTimers();
    }
  });
  for (const dir of dirs) assert.ok(fs.existsSync(dir) && log.includes(dir));
  pending.reject(new Error('stopped'));
  await vi.waitFor(() => assert.ok(dirs.every((dir) => !fs.existsSync(dir))));
});

test.each(['cancel', 'failure'])(
  'CLI exits on %s with an open builder timer',
  async (scenario) => {
    const { host } = checkout({ app: 'source' });
    const extra = `build: {async run(request, context) {
    context.started({id:'job'});
    setInterval(()=>{},60000);
    if (${JSON.stringify(scenario)} === 'cancel') process.emit('SIGINT');
    context.ended();
    throw new Error('compiler failure');
  }},`;
    selectPlugin(host.env.AGENT_DEVICE_HOME, 'fake', pluginSource('fake', { extra }));
    const cli = new URL('../../../cli.ts', import.meta.url).href;
    const script = `import {runCli} from ${JSON.stringify(cli)};
    await runCli(${JSON.stringify([...approvalArgs, '--json'])},{
      sendToDaemon:async()=>({ok:true,data:{device:${JSON.stringify(device)},availableCommands:['install']}})
    });`;
    const result = await runCmd(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      {
        cwd: host.cwd,
        env: {
          ...host.env,
          FIXTURE: 'fixture-value',
          AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
        },
        allowFailure: true,
        timeoutMs: 10000,
      },
    );
    assert.equal(result.exitCode, 1);
    assert.match(
      result.stdout,
      scenario === 'cancel' ? /build_canceled/ : /build_run_failed/,
      result.stderr,
    );
  },
  15000,
);

test.each(['missing', 'physical', 'stopped', 'unsupported', 'account'])(
  'refuses %s before starting a job',
  async (scenario) => {
    const run = vi.fn(async () => ({ artifactPath: 'unused' }));
    const host = fakeBuilder(run);
    const { client } = fakeDevice(scenario);
    const account = scenario === 'account';
    const log = await withCapturedStderrAsync(async () => {
      await expect(
        runBuild(host, account ? { ...approval, buildKeyEnv: undefined } : approval, client),
      ).rejects.toHaveProperty(
        'details.reason',
        account ? 'build_key_required' : 'build_device_unavailable',
      );
    });
    assert.doesNotMatch(log, /Approved/);
    assert.equal(run.mock.calls.length, 0);
  },
);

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
  vi.spyOn(fs.promises, 'readlink').mockRejectedValueOnce({ code: 'ENOENT' });
  await assert.rejects(preview(), {
    details: { reason: 'build_source_changed', retriable: true, path: 'alias' },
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

test.each(['saved', 'modified', 'deleted'])(
  'can retry a file %s during staging',
  async (change) => {
    const { write, cwd, preview } = checkout({ a: 'first', b: 'old' });
    const copy = fs.promises.copyFile;
    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
      if (change === 'deleted') fs.unlinkSync(path.join(cwd, 'a'));
      else write(change === 'saved' ? 'b' : 'a', 'updated');
      await copy(...args);
    });
    const file = change === 'saved' ? 'b' : 'a';
    await assert.rejects(preview(), {
      details: { reason: 'build_source_changed', path: file, retriable: true },
    });
  },
);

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
