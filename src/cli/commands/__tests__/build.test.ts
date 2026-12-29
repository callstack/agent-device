import { createAgentDeviceClient } from '@agent-device/client';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runCmd, withCommandExecutorOverride } from '@agent-device/host-kit/command';
import {
  mkdtempForTestSync,
  pluginSource,
  selectPlugin,
  withCapturedStderrAsync,
  withCapturedStdoutAsync,
} from '@agent-device/test-kit';
import * as store from '@agent-device/plugins/store';
import type { AgentDeviceDaemonTransport } from '@agent-device/contracts/client';
import {
  artifact,
  checkout,
  fakeBuilder,
  buildHost,
  device,
  fakeDevice,
  fakeLease,
  id,
  approval,
  approvalArgs,
} from './build.fixtures.ts';
import { AppError } from '@agent-device/kernel/errors';
import limrun from '@agent-device/limrun';
import { startBuildTimings } from '../build-timings.ts';
import { approvedBuild } from '../build-run.ts';
import { previewBuild, sendBuild } from '../build.ts';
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
  assert.match(text, /No source was sent. Nothing was billed./);
  assert.match(text, /API key or CLI login is required. Run agent-device auth login/);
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

test('adds repeated builder stages in first-run order and ignores unknown and late stages', async () => {
  let lateStage: () => void;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const host = fakeBuilder(async ({ outDir }, ctx) => {
    ctx.started({ id: 'job' });
    ctx.stage?.('queued');
    now += 10;
    ctx.stage?.('preparing');
    now += 20;
    ctx.stage?.('queued');
    now += 5;
    ctx.stage?.('unknown' as 'queued');
    now += 2;
    ctx.stage?.('compiling');
    now += 30.4;
    ctx.stage?.();
    now += 900;
    lateStage = () => ctx.stage?.('queued');
    ctx.ended();
    return artifact(outDir);
  });
  const { deviceTransport } = fakeDevice();
  const transport: AgentDeviceDaemonTransport = async (request) => {
    if (request.command === 'install') {
      lateStage();
      now += 12;
    }
    return deviceTransport(request);
  };
  await withCapturedStderrAsync(async () => {
    const text = await withCapturedStdoutAsync(() =>
      sendBuild(host, { ...approval, json: true }, createAgentDeviceClient({}, { transport }), []),
    );
    expect(JSON.parse(text).data.timings).toEqual([
      { stage: 'staging', ms: 0 },
      { stage: 'queued', ms: 17 },
      { stage: 'preparing', ms: 20 },
      { stage: 'compiling', ms: 30 },
      { stage: 'installing', ms: 12 },
      { stage: 'opening', ms: 0 },
      { stage: 'verifying', ms: 0 },
    ]);
  });
});

test.each([
  [true, true],
  [false, true],
  [false, false],
])('runs the approved CLI on the selected simulator (ended=%s, json=%s)', async (ended, json) => {
  const { calls, deviceTransport: sendToDaemon } = fakeDevice();
  let root = '';
  const host = fakeBuilder(async (request, ctx) => {
    root = path.dirname(request.sourceDir);
    assert.equal(request.outDir, path.join(root, 'output'));
    assert.deepEqual(calls, ['capabilities']);
    assert.equal(request.target, undefined);
    assert.ok(!('xcodeVersion' in request));
    assert.equal(request.maxMinutes, 5);
    assert.deepEqual(ctx.env, { AGENT_DEVICE_BUILD_KEY: 'fixture-value' });
    assert.deepEqual(fs.readdirSync(request.sourceDir), ['app']);
    ctx.started({ id: 'queued' });
    ctx.log('retained app ' + ctx.env.AGENT_DEVICE_BUILD_KEY);
    if (ended) ctx.ended();
    // A version that nobody asked for stays out of the result.
    return { ...artifact(request.outDir), xcodeVersion: '27.1' };
  });
  const log = await withCapturedStderrAsync(async () => {
    const text = await withCapturedStdoutAsync(() =>
      runCli(json ? [...approvalArgs, '--json'] : approvalArgs, { sendToDaemon }, host),
    );
    if (!json) return assert.match(text, /confirmed org.example.Demo in demo/);
    const { data } = JSON.parse(text);
    assert.ok(!('xcodeVersion' in data));
    expect(data.timings.map((t: { stage: string }) => t.stage)).toEqual([
      'staging',
      'installing',
      'opening',
      'verifying',
    ]);
    expect(data).toMatchObject({
      stage: 'confirmed',
      session: 'demo',
      bundleId: id,
      job: { id: 'queued', state: ended ? 'ended' : 'running' },
    });
    if (!ended)
      assert.equal(
        data.warning,
        `Build ${data.buildId}. Job queued may still be running. The build limit is 5 minutes. Queueing and preparation can add time.`,
      );
    assert.doesNotMatch(text, /failed|fixture-value/);
  });
  assert.match(
    log,
    /file names only.*Will install.*\nBuild .*\nJob queued\nretained app \[redacted\]/,
  );
  if (!json) assert.match(log, /Total [\d.]+s \(.*s, .*s\)/);
  if (!ended) assert.match(log, /Build .* Job queued may still be running/);
  assert.doesNotMatch(log, /fixture-value|failed/);
  assert.deepEqual(calls, ['capabilities', 'install', 'open', 'prepare', 'appstate']);
  assert.ok(!fs.existsSync(root));
});

test.each([true, false])(
  'reports opened on a simulator without prepare (json=%s)',
  async (json) => {
    const { calls, deviceTransport: sendToDaemon } = fakeDevice('no prepare');
    const host = fakeBuilder({
      xcode: true,
      run: async ({ outDir, xcodeVersion }, ctx) => {
        ctx.started({ id: 'job' });
        ctx.ended();
        return { ...artifact(outDir), xcodeVersion: `${xcodeVersion}.1` };
      },
    });
    const args = [...approvalArgs, '--xcode', '27', ...(json ? ['--json'] : [])];
    await withCapturedStderrAsync(async () => {
      const text = await withCapturedStdoutAsync(() => runCli(args, { sendToDaemon }, host));
      const message = /Installed and opened org.example.Demo in demo.*cannot confirm.*foreground/;
      if (json)
        expect(JSON.parse(text).data).toMatchObject({
          stage: 'opened',
          xcodeVersion: '27.1',
          timings: [{ stage: 'staging' }, { stage: 'installing' }, { stage: 'opening' }],
          bundleId: id,
          session: 'demo',
          message: expect.stringMatching(message),
        });
      else {
        assert.match(text, message);
        assert.match(text, /^Build \S+ with Xcode 27.1\. /);
      }
    });
    assert.deepEqual(calls, ['capabilities', 'install', 'open']);
  },
);

test.each([
  ['install', 'build_install_failed', 'built'],
  ['booking ended', 'build_lease_lost', 'built'],
  ['snapshot ended', 'build_lease_lost', 'installed'],
  ['cancel during download', 'build_canceled', 'built'],
  ['cancel before install', 'build_canceled', 'built'],
  ['cancel install', 'build_canceled', 'built'],
  ['cancel open', 'build_canceled', 'installed'],
  ...['capture', 'missing snapshot', 'activation', 'wrong open'].map((name) => [
    name,
    'build_open_unconfirmed',
    'installed',
  ]),
  ...['prepare', 'session', 'other app', 'background'].map((name) => [
    name,
    'build_foreground_unconfirmed',
    'installed',
  ]),
])('keeps only the download after %s', async (scenario, reason, stage) => {
  const controller = new AbortController();
  const { client, calls } = fakeDevice(scenario, controller);
  const timings = startBuildTimings();
  if (scenario === 'cancel before install') {
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (...args) => {
      await rename(...args);
      controller.abort();
    });
  }
  let root = '';
  const host = fakeBuilder(async (request, ctx) => {
    root = path.dirname(request.outDir);
    ctx.started({ id: 'job' });
    ctx.ended();
    if (scenario === 'cancel during download') controller.abort();
    fs.mkdirSync(path.join(request.outDir, 'sync'));
    return artifact(request.outDir);
  });
  const flags = {
    ...approval,
    stateDir: 'a b',
    remoteConfig: 'profile',
    daemonBaseUrl: 'https://example.test',
  };
  await withCapturedStderrAsync(async () => {
    const { signal } = controller;
    const options = { flags, host, signal, client, approval: 'approved', timings };
    const result = withBuildSource(host, [], signal, (preview, sourceDir, cleanup) =>
      approvedBuild({ ...options, preview, sourceDir, cleanup }),
    );
    await assert.rejects(result, (error: AppError) => {
      const file = path.join(root, 'app.tar.gz');
      expect(error.details).toMatchObject({ reason, stage, artifactPath: file });
      assert.ok(error.message.includes(file));
      if (scenario === 'cancel before install' || scenario === 'cancel during download') {
        expect(calls).toEqual(['capabilities']);
        expect(timings.entries().map((t) => t.stage)).not.toContain('installing');
      }
      if (scenario === 'install') assert.match(error.message, /Build finished. Install failed/);
      const lost = reason === 'build_lease_lost';
      if (lost) {
        assert.match(error.message, /The device is no longer available\.$/);
        assert.doesNotMatch(error.message, /disconnect/);
      }
      const install = `agent-device install ${file} --platform ios${lost ? '' : ' --udid sim'} --session demo --state-dir 'a b' --remote-config profile --daemon-base-url https://example.test`;
      assert.equal(
        error.details?.hint,
        lost
          ? `Run agent-device disconnect in this session, then connect again. Then run: ${install}`
          : install,
      );
      assert.deepEqual(fs.readdirSync(root), ['app.tar.gz']);
      fs.rmSync(root, { recursive: true });
      return true;
    });
  });
});

test.each(['link', 'outside', 'rename'])(
  'rejects a builder output %s before install',
  async (scenario) => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { client, calls } = fakeDevice();
    const host = fakeBuilder(async ({ outDir, sourceDir }, ctx) => {
      ctx.started({ id: 'job' });
      ctx.ended();
      ctx.stage?.('downloading');
      now += 15;
      if (scenario === 'rename') {
        vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
          now += 100;
          throw new Error('cannot move download');
        });
        return artifact(outDir);
      }
      const file = path.join(sourceDir, 'app');
      const link = path.join(outDir, 'link');
      fs.symlinkSync(file, link);
      return { artifactPath: scenario === 'link' ? link : file };
    });
    await withCapturedStderrAsync(async () => {
      await expect(sendBuild(host, approval, client, [])).rejects.toMatchObject({
        details: {
          reason: 'build_output_unavailable',
          timings: [{ stage: 'staging' }, { stage: 'downloading', ms: 15 }],
        },
      });
    });
    assert.deepEqual(calls, ['capabilities']);
  },
);

test('ends timing when the builder throws synchronously', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const host = fakeBuilder((_, ctx) => {
    ctx.stage?.('queued');
    now += 10;
    queueMicrotask(() => {
      now += 100;
      ctx.stage?.('preparing');
    });
    throw new Error('lost');
  });
  await withCapturedStderrAsync(async () => {
    await expect(sendBuild(host, approval, fakeDevice().client, [])).rejects.toMatchObject({
      details: { timings: [{ stage: 'staging' }, { stage: 'queued', ms: 10 }] },
    });
  });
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
      await expect(sendBuild(host, approval, client, [])).rejects.toMatchObject({
        message:
          scenario === 'download'
            ? expect.stringMatching(
                /download \[redacted\]x{4000,4096}\nOmitted tracked files: .*\.env/,
              )
            : expect.stringMatching(
                /The build limit is 5 minutes\. Queueing and preparation can add time\..*\nOmitted tracked files: .*\.env/,
              ),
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

test('names the install command for a missing builder plugin', async () => {
  const flags = { ...approval, builder: 'limrun' };
  await expect(sendBuild(buildHost(), flags, fakeDevice().client, [])).rejects.toMatchObject({
    details: {
      installCommand: expect.stringMatching(/^agent-device plugins add @agent-device\/limrun/),
      hint: expect.stringMatching(
        /agent-device plugins add @agent-device\/limrun.*plugins list --json/s,
      ),
    },
  });
});

test.each(['metadata', 'module'])(
  'keeps the catalog repair step for broken %s',
  async (failure) => {
    const host = buildHost();
    const home = host.env.AGENT_DEVICE_HOME;
    const name = '@agent-device/limrun';
    const dir = selectPlugin(home, name, 'throw new Error("broken module");', {
      claims: { apiVersion: 3, provider: 'limrun' },
    });
    const config = path.join(home, 'config.json');
    const selection = JSON.parse(fs.readFileSync(config, 'utf8'));
    selection.plugins[name].version = 'next';
    fs.writeFileSync(config, JSON.stringify(selection));
    if (failure === 'metadata') fs.unlinkSync(path.join(dir, 'package.json'));
    const flags = { ...approval, builder: 'limrun' };
    await expect(sendBuild(host, flags, fakeDevice().client, [])).rejects.toMatchObject({
      details: {
        reason: failure === 'metadata' ? 'plugin-unavailable' : 'build_plugin_load_failed',
        hint: expect.stringMatching(/plugins list --json.*plugins update @agent-device\/limrun/s),
      },
    });
  },
);

test('reports an unreadable plugin selection even without a provider claim', async () => {
  const host = buildHost();
  fs.writeFileSync(path.join(host.env.AGENT_DEVICE_HOME, 'config.json'), '{"plugins":null}');
  await expect(sendBuild(host, approval, fakeDevice().client, [])).rejects.toMatchObject({
    message: expect.stringContaining('Plugin config must contain an object'),
    details: { reason: 'build_plugin_load_failed' },
  });
});

test('an empty package name preserves install advice for a missing builder', async () => {
  const host = buildHost();
  fs.writeFileSync(path.join(host.env.AGENT_DEVICE_HOME, 'config.json'), '{"plugins":{"":{}}}');
  const flags = { ...approval, builder: 'limrun' };
  await expect(sendBuild(host, flags, fakeDevice().client, [])).rejects.toMatchObject({
    details: {
      reason: 'plugin-not-installed',
      hint: expect.stringContaining('agent-device plugins add @agent-device/limrun'),
    },
  });
});

test('distinguishes a loaded provider without a builder from an unavailable plugin', async () => {
  const host = fakeBuilder(undefined, 'limrun');
  await expect(
    sendBuild(host, { ...approval, builder: 'limrun' }, fakeDevice().client, []),
  ).rejects.toMatchObject({
    message: 'The limrun plugin does not support builds.',
    details: {
      reason: 'build_provider_unavailable',
      hint: expect.stringMatching(/agent-device plugins list.*update.*choose a builder/),
    },
  });
});

test('reports a builder load failure before catalog installation advice', async () => {
  const cause = new Error('plugin store unreadable');
  vi.spyOn(store, 'storePluginCandidates').mockRejectedValueOnce(cause);
  const flags = { ...approval, builder: 'limrun' };
  await expect(sendBuild(buildHost(), flags, fakeDevice().client, [])).rejects.toMatchObject({
    message: expect.stringContaining(cause.message),
    details: {
      reason: 'build_plugin_load_failed',
      hint: expect.stringContaining('agent-device plugins list --json'),
    },
  });
});

test('reports the load error for a broken plugin', async () => {
  vi.spyOn(store, 'storePluginCandidates').mockResolvedValue([
    {
      source: 'store',
      declaredClaims: [{ kind: 'provider', id: 'fake' }],
      load: () => {
        throw new Error('broken module');
      },
    },
  ]);
  await expect(sendBuild(buildHost(), approval, fakeDevice().client, [])).rejects.toMatchObject({
    message: expect.stringContaining('broken module'),
    details: { reason: 'build_plugin_load_failed', pluginReason: 'plugin_load_failed' },
    cause: undefined,
  });
});

test('refuses another platform before reading the working tree', async () => {
  await expect(
    previewBuild({ cwd: 'nonexistent', env: {} }, { ...approval, platform: 'android' }),
  ).rejects.toHaveProperty('details.reason', 'build_invalid_options');
});

test('reports definite refusal separately from a lost reply', async () => {
  const host = fakeBuilder(limrun().contributes[0]!.build!.run);
  await withCapturedStderrAsync(async () => {
    await expect(sendBuild(host, approval, fakeDevice().client, [])).rejects.toMatchObject({
      message: expect.stringMatching(/^No build was started. Limrun requires an iOS scheme/),
      details: {
        reason: 'build_not_started',
        job: { state: 'not-started' },
        pluginReason: 'limrun_build_unsupported',
        dispatched: 'no',
      },
    });
  });
});

test('a cancel before dispatch leaves the job unstarted', async () => {
  const host = fakeBuilder((request, context) => {
    process.listeners('SIGINT').at(-1)!('SIGINT');
    return limrun().contributes[0]!.build!.run(request, context);
  });
  await withCapturedStderrAsync(async () => {
    await expect(sendBuild(host, approval, fakeDevice().client, [])).rejects.toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'build_canceled', job: { state: 'not-started' }, dispatched: 'no' },
    });
  });
});

test.each(['staging', 'local', 'lost', 'refused', 'cancel'])(
  'protects the build device (%s)',
  async (scenario) => {
    const { client, calls, beats, scopes, leaseId } = fakeLease(scenario);
    const flags = { ...approval, leaseId, json: true };
    let root = '';
    const host = fakeBuilder(async ({ outDir }, ctx) => {
      root = path.dirname(outDir);
      ctx.started({ id: 'job' });
      await vi.advanceTimersByTimeAsync(39_000);
      if (scenario === 'cancel') process.listeners('SIGINT').at(-1)!('SIGINT');
      await vi.advanceTimersByTimeAsync(scenario === 'cancel' ? 4000 : 64_000);
      ctx.ended();
      // A canceled build drops the advice of the plugin.
      if (scenario === 'cancel')
        throw new AppError('COMMAND_FAILED', 'stopped', { hint: 'Plugin advice.' });
      ctx.signal.throwIfAborted();
      return artifact(outDir);
    });
    if (scenario === 'staging') {
      const copy = fs.promises.copyFile;
      vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
        await vi.advanceTimersByTimeAsync(61_000);
        await copy(...args);
      });
    }
    vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await withCapturedStderrAsync(async () => {
        const result = withCapturedStdoutAsync(() => sendBuild(host, flags, client, []));
        if (scenario === 'cancel') {
          await expect(result).rejects.toMatchObject({
            message: expect.stringMatching(/^Build .* canceled\. Job job ended\./),
            details: { reason: 'build_canceled', hint: undefined },
          });
        } else if (scenario === 'lost') {
          const failure = await result.catch((error: AppError) => error);
          const file = path.join(root, 'app.tar.gz');
          expect(failure).toMatchObject({
            message: expect.stringContaining('device is no longer available'),
            details: {
              reason: 'build_lease_lost',
              stage: 'built',
              artifactPath: file,
              hint: `Run agent-device disconnect in this session, then connect again. Then run: agent-device install ${file} --platform ios --session demo`,
            },
          });
          expect(fs.readFileSync(file, 'utf8')).toBe('download');
          expect(calls).toEqual(['capabilities', 'install']);
        } else expect(JSON.parse(await result).data.stage).toBe('confirmed');
      });
      const duration = scenario === 'staging' ? 164_000 : 39_000;
      const expected = Array.from({ length: Math.ceil(duration / 20_000) }, (_, i) => i * 20_000);
      expect(beats).toEqual(leaseId ? expected : []);
      for (const meta of scopes)
        expect(meta).toMatchObject({ leaseId, tenantId: 'tenant', runId: 'run' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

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
    const { signal } = controller;
    const { client } = fakeDevice();
    const result = withBuildSource(host, [], signal, async (preview, sourceDir, cleanup) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const options = { flags: approval, host, signal, client, approval: 'ok' };
      const timings = startBuildTimings();
      return approvedBuild({ ...options, preview, sourceDir, cleanup, timings });
    });
    try {
      const checked = expect(result).rejects.toMatchObject({
        message: expect.stringMatching(
          /^Cancellation requested for build .*\. Job stuck may still be running/,
        ),
        details: { reason: 'build_end_unconfirmed', job: { state: 'running', id: 'stuck' } },
      });
      await vi.waitFor(() => assert.ok(controller.signal.aborted));
      await vi.advanceTimersByTimeAsync(10_000);
      await checked;
    } finally {
      vi.useRealTimers();
    }
  });
  assert.match(log, /Waiting up to 10 seconds.*Ctrl-C again/);
  for (const dir of dirs) assert.ok(fs.existsSync(dir) && log.includes(path.dirname(dir)));
  pending.reject(new Error('stopped'));
  await vi.waitFor(() => assert.ok(dirs.every((dir) => !fs.existsSync(dir))));
});

test.each(['cancel', 'device cancel', 'failure', 'lost'])(
  'CLI exits on %s even with an open timer',
  async (scenario) => {
    const host = buildHost();
    const extra = `build: {async run(request, context) {
    if (${JSON.stringify(scenario)} === 'lost') throw new Error('lost');
    context.started({id:'job'});
    context.stage?.('compiling');
    setInterval(()=>{},60000);
    if (${JSON.stringify(scenario)} === 'cancel') {
      process.emit('SIGINT');
      context.stage?.('downloading');
    }
    context.ended();
    throw new Error('compiler failure');
  }},`;
    selectPlugin(host.env.AGENT_DEVICE_HOME, 'fake', pluginSource('fake', { extra }));
    const cli = new URL('../../../cli.ts', import.meta.url).href;
    const script = `import {runCli} from ${JSON.stringify(cli)};
    await runCli(${JSON.stringify([...approvalArgs, '--json'])},{
      sendToDaemon:async()=>{
        if (${JSON.stringify(scenario)} === 'device cancel') { process.emit('SIGINT'); throw Error('aborted'); }
        return {ok:true,data:{device:${JSON.stringify(device)},availableCommands:['install','open','snapshot','prepare']}};
      }
    });`;
    const result = await runCmd(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      {
        cwd: host.cwd,
        env: { ...host.env, AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' },
        allowFailure: true,
        timeoutMs: 10000,
      },
    );
    assert.equal(result.exitCode, 1);
    const { details } = JSON.parse(result.stdout).error;
    expect(details.timings.map((t: { stage: string }) => t.stage)).toEqual(
      scenario === 'device cancel' || scenario === 'lost' ? ['staging'] : ['staging', 'compiling'],
    );
    if (scenario === 'lost') return assert.deepEqual(details.job, { state: 'unknown' });
    const reason = scenario.endsWith('cancel') ? 'build_canceled' : 'build_run_failed';
    assert.equal(details.reason, reason, result.stderr);
  },
  15000,
);

test.each(['missing', 'physical', 'stopped', 'no install', 'no open', 'no snapshot', 'account'])(
  'refuses %s before starting a job',
  async (scenario) => {
    const run = vi.fn(async () => ({ artifactPath: 'unused' }));
    const host = fakeBuilder(run);
    const { client } = fakeDevice(scenario);
    const account = scenario === 'account';
    const flags = account ? { ...approval, buildKeyEnv: undefined } : approval;
    const reason = account ? 'build_key_required' : 'build_device_unavailable';
    const log = await withCapturedStderrAsync(async () => {
      await expect(sendBuild(host, flags, client, [])).rejects.toHaveProperty(
        'details.reason',
        reason,
      );
    });
    assert.doesNotMatch(log, /Approved/);
    assert.equal(run.mock.calls.length, 0);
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
  let active = 0;
  let peak = 0;
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args) => {
    peak = Math.max(peak, ++active);
    await copy(...args);
    active--;
  });
  assert.deepEqual((await preview()).files.map((file) => file.path), names);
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

test.each(['failure', 'cancel'])('cleans the staging directory after %s', async (outcome) => {
  const { host, write } = checkout({
    asset:
      'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 100\n',
  });
  write('.git/info/attributes', 'asset filter=lfs\n');
  const create = fs.promises.mkdtemp;
  let staged = '';
  vi.spyOn(performance, 'now').mockImplementation(() =>
    !staged ? 0 : fs.existsSync(staged) ? 10 : 110,
  );
  vi.spyOn(fs.promises, 'mkdtemp').mockImplementation(async (prefix) => {
    staged = await create(prefix);
    if (outcome === 'cancel') process.listeners('SIGINT').at(-1)!('SIGINT');
    return staged;
  });
  const timings = [{ stage: 'staging', ms: 10 }];
  await expect(sendBuild(host, approval, fakeDevice().client, [])).rejects.toMatchObject(
    outcome === 'cancel'
      ? { details: { reason: 'request_canceled', timings } }
      : {
          message: expect.stringMatching(/git lfs pull/),
          details: { reason: 'build_lfs_pointer', path: 'asset', timings },
        },
  );
  assert.ok(staged && !fs.existsSync(staged));
});
