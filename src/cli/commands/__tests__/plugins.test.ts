import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCmdSync } from '@agent-device/host-kit/command';
import * as command from '@agent-device/host-kit/command';
import { afterEach, test, vi } from 'vitest';
import { runCli } from '../../../cli.ts';
import * as pluginStore from '@agent-device/plugins/store';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import {
  beginStdoutCapture,
  buildOnlyPluginSource,
  pluginHome,
  pluginSource,
  selectPlugin,
} from '@agent-device/test-kit';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import { approvalArgs, buildHost, fakeDevice, id } from './build.fixtures.ts';
import { parseArgs, parseRawArgs, usageForCommand } from '../../parser/args.ts';

vi.mock('../../../provider-device-runtimes.ts', () => {
  throw new Error('provider runtimes must remain unloaded');
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('plugins list and remove route through the CLI and emits JSON without daemon access or setup', async () => {
  const { home } = pluginHome();
  vi.stubEnv('AGENT_DEVICE_HOME', home);
  vi.stubEnv('AGENT_DEVICE_STATE_DIR', path.join(home, 'state'));
  vi.stubEnv('AGENT_DEVICE_NO_UPDATE_NOTIFIER', '1');
  const marker = path.join(home, 'setup');
  selectPlugin(
    home,
    'example',
    `import fs from 'node:fs';
     export default () => ({
       apiVersion: 3, contributes: [{ kind: 'provider', provider: "example", credentials: { variables: [] },
       setup: async () => { fs.writeFileSync(${JSON.stringify(marker)}, 'yes'); throw new Error('must not set up'); },
       }],
     });`,
  );
  const sendToDaemon = vi.fn(async () => {
    throw new Error('unexpected daemon access');
  });
  const stdoutCapture = beginStdoutCapture();
  let stdout = '';
  try {
    await runCli(['plugins', 'list', '--json'], {
      sendToDaemon,
    });
    stdout = stdoutCapture.read();
    const result = JSON.parse(stdout);
    assert.equal(result.success, true);
    assert.deepEqual(result.data.plugins, [
      { name: 'example', version: '2.0.0', provider: 'example', compatible: true },
    ]);
    assert.equal(sendToDaemon.mock.calls.length, 0);
    await runCli(['plugins', 'remove', 'example', '--json'], { sendToDaemon });
    assert.deepEqual(JSON.parse(stdoutCapture.read().slice(stdout.length)).data.plugins, []);
    assert.ok(!fs.existsSync(marker));
  } finally {
    stdoutCapture.restore();
  }
});

test('plugin schema exposes operator help and preserves scoped npm package specs', async () => {
  const args = parseRawArgs(['plugins', 'add', '@example/provider@^1.0.0', '--json']);
  assert.equal(args.command, 'plugins');
  assert.deepEqual(args.positionals, ['add', '@example/provider@^1.0.0']);
  const help = await usageForCommand('plugins');
  assert.ok(help);
  assert.match(help, /plugins list\|add .*remove <package> \[--state-dir <path>\]/);
  assert.match(help, /add <package\[@version\]\|path\.tgz>/);
  assert.deepEqual(parseRawArgs(['plugins', 'add', './plugin.tgz', '--json']).positionals, [
    'add',
    './plugin.tgz',
  ]);
});

const DORMANT_LIMRUN = {
  provider: 'limrun',
  source: 'store',
  package: '@agent-device/limrun',
  state: 'dormant',
  dormant: {
    reason: 'missing_provider_credentials',
    message: 'Limrun requires LIMRUN_API_KEY, or an instance variable set.',
    hint: 'Set LIMRUN_API_KEY for the account.',
  },
  credentials: { variables: ['LIMRUN_API_KEY'], byBackend: {} },
};

test('plugins list reports failed and dormant daemon claims next to the store selections', async () => {
  const { home } = pluginHome();
  const stateDir = path.join(home, 'state');
  vi.stubEnv('AGENT_DEVICE_HOME', home);
  vi.stubEnv('AGENT_DEVICE_STATE_DIR', stateDir);
  vi.stubEnv('AGENT_DEVICE_NO_UPDATE_NOTIFIER', '1');
  const owner = readCurrentOwnerIdentity();
  const failed = {
    provider: 'example',
    source: 'store',
    package: 'example',
    version: '1.2.3',
    state: 'failed',
    error: { code: 'INVALID_ARGS', message: 'bad plugin', reason: 'invalid_plugin' },
    credentials: { variables: [], byBackend: {} },
  };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'daemon.json'),
    JSON.stringify({
      token: 't',
      port: 1,
      pid: owner.pid,
      processStartTime: owner.startTime,
      plugins: [failed, DORMANT_LIMRUN],
    }),
  );
  selectPlugin(home, 'example', pluginSource('example'));
  const stdoutCapture = beginStdoutCapture();
  try {
    await runCli(['plugins', 'list', '--json'], {
      sendToDaemon: vi.fn(async () => {
        throw new Error('unexpected daemon access');
      }),
    });
    const { data } = JSON.parse(stdoutCapture.read());
    assert.deepEqual(data.daemon, { pid: owner.pid, stateDir, plugins: [failed, DORMANT_LIMRUN] });
    assert.equal(data.plugins[0].name, 'example');
  } finally {
    stdoutCapture.restore();
  }
});

test('every plugins action and daemon status read --state-dir, which names the daemon they report', async () => {
  for (const argv of [['list'], ['add', 'example'], ['update', 'example'], ['remove', 'example']]) {
    assert.equal(
      parseArgs(['plugins', ...argv, '--state-dir', '/tmp/state']).flags.stateDir,
      '/tmp/state',
      argv[0],
    );
  }
  assert.equal(
    parseArgs(['daemon', 'status', '--state-dir', '/tmp/state']).flags.stateDir,
    '/tmp/state',
  );
  assert.throws(() => parseArgs(['daemon', 'status', '--clean']), { code: 'INVALID_ARGS' });
  const help = await usageForCommand('daemon');
  assert.match(help ?? '', /daemon status \[--state-dir <path>\]/);
});

async function readPluginStatusText(
  home: string,
  stateDir: string,
  args: string[],
): Promise<string> {
  vi.stubEnv('AGENT_DEVICE_HOME', home);
  vi.stubEnv('AGENT_DEVICE_STATE_DIR', stateDir);
  vi.stubEnv('AGENT_DEVICE_NO_UPDATE_NOTIFIER', '1');
  const stdoutCapture = beginStdoutCapture();
  try {
    await runCli(args, {
      sendToDaemon: vi.fn(async () => {
        throw new Error('unexpected daemon access');
      }),
    });
    return stdoutCapture.read();
  } finally {
    stdoutCapture.restore();
  }
}

test('plugins list and daemon status distinguish dormancy from failure in text', async () => {
  const { home } = pluginHome();
  const stateDir = path.join(home, 'state');
  const owner = readCurrentOwnerIdentity();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'daemon.json'),
    JSON.stringify({
      token: 't',
      port: 1,
      pid: owner.pid,
      processStartTime: owner.startTime,
      plugins: [
        {
          provider: 'example',
          source: 'store',
          package: 'example',
          state: 'failed',
          error: { code: 'INVALID_ARGS', message: 'bad plugin', reason: 'invalid_plugin' },
          credentials: { variables: [], byBackend: {} },
        },
        DORMANT_LIMRUN,
        {
          provider: 'example-builds',
          source: 'store',
          package: 'builds-package',
          state: 'active',
          buildsOnly: true,
          credentials: { variables: [], byBackend: {} },
        },
      ],
    }),
  );
  selectPlugin(home, 'example', pluginSource('example'));
  const text = await readPluginStatusText(home, stateDir, ['plugins', 'list']);
  assert.match(text, /example@.* \(example\)/);
  assert.match(text, /The running daemon did not register example: bad plugin/);
  assert.match(
    text,
    /The running daemon lists @agent-device\/limrun as dormant \(missing_provider_credentials\): Limrun requires LIMRUN_API_KEY/,
  );
  assert.doesNotMatch(text, /did not register @agent-device\/limrun/);
  const status = await readPluginStatusText(home, stateDir, ['daemon', 'status']);
  assert.match(status, /example - failed: bad plugin/);
  assert.match(status, /@agent-device\/limrun - dormant \(missing_provider_credentials\)/);
  assert.match(status, /example-builds \[store\] builds-package - active, builds only/);
});

test('plugins list says when the daemon record cannot be used instead of hiding it', async () => {
  const { home } = pluginHome();
  const stateDir = path.join(home, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'daemon.json'), '{not json');
  const text = await readPluginStatusText(home, stateDir, ['plugins', 'list']);
  assert.match(text, /No provider plugins installed\./);
  assert.match(text, /daemon record for .* is invalid, so its providers are unknown/);
});

test.each(['relative', 'absolute'])(
  'plugins add installs a %s archive without loading the factory',
  async (form) => {
    const { home } = pluginHome();
    vi.stubEnv('AGENT_DEVICE_HOME', home);
    vi.stubEnv('AGENT_DEVICE_STATE_DIR', path.join(home, 'state'));
    vi.stubEnv('AGENT_DEVICE_NO_UPDATE_NOTIFIER', '1');
    const source = path.join(home, 'source');
    fs.mkdirSync(source);
    const marker = path.join(home, 'executed');
    fs.writeFileSync(
      path.join(source, 'package.json'),
      JSON.stringify({
        name: 'cli-artifact',
        version: '1.0.0',
        type: 'module',
        engines: { node: '>=22.12' },
        'agent-device': { apiVersion: 3, provider: 'cli-artifact' },
        exports: { './agent-device': './plugin.mjs' },
        scripts: { preinstall: 'node sentinel.cjs' },
      }),
    );
    fs.writeFileSync(
      path.join(source, 'sentinel.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'script')`,
    );
    fs.writeFileSync(
      path.join(source, 'plugin.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'factory'); export default () => ({});`,
    );
    const packedResult = runCmdSync(
      'npm',
      ['pack', '--ignore-scripts', '--no-json', '--pack-destination', home],
      { cwd: source },
    );
    assert.equal(packedResult.exitCode, 0, packedResult.stderr);
    const archive = path.join(home, packedResult.stdout.trim());
    const capture = beginStdoutCapture();
    try {
      const input = form === 'relative' ? `./${path.basename(archive)}` : archive;
      await runCli(
        ['plugins', 'add', input, '--json'],
        { sendToDaemon: vi.fn() },
        {
          cwd: home,
          env: {
            ...process.env,
            AGENT_DEVICE_HOME: home,
            AGENT_DEVICE_STATE_DIR: path.join(home, 'state'),
            AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
          },
        },
      );
      const { data } = JSON.parse(capture.read());
      assert.equal(data.artifact.name, 'cli-artifact');
      assert.equal(data.artifact.version, '1.0.0');
      assert.match(data.artifact.integrity, /^sha512-/);
      assert.equal(data.artifact.compatibility, 'unchecked');
      assert.equal('plugins' in data, false);
      assert.equal(data.restartRequired, true);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      capture.restore();
    }
  },
);

test.each([
  [false, './fixture.tgz'],
  [true, '../fixture.tgz'],
  [true, path.resolve('/fixture.tgz')],
] as const)(
  'artifact receipt uses the executing CLI host (json=%s, input=%s)',
  async (json, input) => {
    const { home, env } = pluginHome();
    const cwd = path.join(home, 'workspace');
    const stateDir = path.join(home, 'state');
    fs.mkdirSync(cwd);
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'daemon.json'), '{invalid');
    const host = {
      cwd,
      env: {
        ...env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
      },
    };
    const artifact = {
      name: 'cli-artifact',
      version: '1.0.0',
      installation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
    };
    const install = vi.spyOn(pluginStore, 'addPluginArtifact').mockResolvedValue(artifact);
    const sendToDaemon = vi.fn(async () => {
      throw new Error('unexpected daemon access');
    });
    const capture = beginStdoutCapture();
    try {
      await runCli(['plugins', 'add', input, ...(json ? ['--json'] : [])], { sendToDaemon }, host);
      assert.equal(install.mock.calls.length, 1);
      assert.equal(install.mock.calls[0]?.[0], input);
      const installedHost = install.mock.calls[0]![1];
      assert.equal(installedHost.cwd, cwd);
      assert.deepEqual(Object.keys(installedHost.env).sort(), Object.keys(host.env).sort());
      for (const [key, value] of Object.entries(host.env))
        assert.equal(installedHost.env[key], value);
      assert.equal(sendToDaemon.mock.calls.length, 0);
      const output = capture.read();
      if (json) {
        const { data } = JSON.parse(output);
        assert.deepEqual(data.artifact, { ...artifact, compatibility: 'unchecked' });
        assert.equal('plugins' in data, false);
        assert.equal(data.daemonRecord, 'invalid');
      } else {
        assert.match(output, /compatibility unchecked/i);
        assert.match(output, /plugins list/);
      }
    } finally {
      capture.restore();
    }
  },
);

test.each(['@example/provider@1.2.3', 'plugin.tgz'])(
  'plugins add routes npm selector %s to the registry manager',
  async (selector) => {
    const { home, env } = pluginHome();
    const host = { cwd: home, env: { ...env, AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' } };
    const change = vi.spyOn(pluginStore, 'changePlugin').mockResolvedValue();
    const artifact = vi.spyOn(pluginStore, 'addPluginArtifact');
    const capture = beginStdoutCapture();
    try {
      await runCli(['plugins', 'add', selector, '--json'], { sendToDaemon: vi.fn() }, host);
      assert.equal(change.mock.calls.length, 1);
      assert.equal(change.mock.calls[0]?.[0], 'add');
      assert.equal(change.mock.calls[0]?.[1], selector);
      assert.equal(artifact.mock.calls.length, 0);
      assert.deepEqual(JSON.parse(capture.read()).data.plugins, []);
    } finally {
      capture.restore();
    }
  },
);

test.each([
  './missing.tgz',
  '../missing.tgz',
  './invalid.zip',
  './directory',
  './directory.tgz',
  'https://example.test/plugin.tgz',
  'file:./plugin.tgz',
])('plugins add rejects %s without a registry install', async (input) => {
  const { home, env } = pluginHome();
  fs.mkdirSync(path.join(home, 'directory'));
  fs.mkdirSync(path.join(home, 'directory.tgz'));
  const host = { cwd: home, env: { ...env, AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' } };
  const registry = vi.spyOn(pluginStore, 'changePlugin');
  const npm = vi.spyOn(command, 'runCmd');
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('test exit');
  });
  const capture = beginStdoutCapture();
  try {
    await assert.rejects(
      runCli(['plugins', 'add', input, '--json'], { sendToDaemon: vi.fn() }, host),
      /test exit/,
    );
    assert.equal(JSON.parse(capture.read()).success, false);
    assert.equal(npm.mock.calls.length, 0);
    if (input.startsWith('./') || input.startsWith('../'))
      assert.equal(registry.mock.calls.length, 0);
  } finally {
    capture.restore();
    exit.mockRestore();
  }
});

test('plugins add installs a scoped pinned registry selector through the store', async () => {
  const { home, env } = pluginHome();
  const host = { cwd: home, env: { ...env, AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' } };
  const npm = vi.spyOn(command, 'runCmd').mockImplementation(async (_program, _args, options) => {
    const project = options!.cwd!;
    const manifest = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
    assert.deepEqual(manifest.dependencies, { '@example/provider': '1.2.3' });
    const directory = path.join(project, 'node_modules', '@example/provider');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: '@example/provider',
        version: '1.2.3',
        type: 'module',
        engines: { node: '>=22.12' },
        'agent-device': { apiVersion: 3, provider: 'example' },
        exports: { './agent-device': './plugin.mjs' },
      }),
    );
    fs.writeFileSync(path.join(directory, 'plugin.mjs'), pluginSource('example'));
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const capture = beginStdoutCapture();
  try {
    await runCli(
      ['plugins', 'add', '@example/provider@1.2.3', '--json'],
      { sendToDaemon: vi.fn() },
      host,
    );
    assert.equal(npm.mock.calls.length, 1);
    const { data } = JSON.parse(capture.read());
    assert.equal(data.plugins[0].name, '@example/provider');
    assert.equal(data.plugins[0].version, '1.2.3');
    assert.equal(data.plugins[0].compatible, true);
  } finally {
    capture.restore();
  }
});

test('a packed build-only plugin with an unknown id builds with and without a device and never connects', async () => {
  const host = buildHost();
  const home = host.env.AGENT_DEVICE_HOME;
  const source = path.join(home, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(
    path.join(source, 'package.json'),
    JSON.stringify({
      name: 'build-artifact',
      version: '1.0.0',
      type: 'module',
      engines: { node: '>=22.12' },
      'agent-device': { apiVersion: 3, provider: 'example-builds' },
      exports: { './agent-device': './plugin.mjs' },
    }),
  );
  fs.writeFileSync(
    path.join(source, 'plugin.mjs'),
    buildOnlyPluginSource(
      'example-builds',
      `async ({ outDir }, context) => {
        context.started({ id: 'job' });
        const artifactPath = outDir + '/app.tar.gz';
        fs.writeFileSync(artifactPath, 'download');
        context.ended();
        return { artifactPath };
      }`,
    ),
  );
  const packed = runCmdSync('npm', ['pack', '--no-json', '--pack-destination', home], {
    cwd: source,
  });
  const { deviceTransport } = fakeDevice();
  const run = (args: string[], sendToDaemon = deviceTransport) =>
    runCliCapture(args, { ...host, sendToDaemon });

  const added = await run(['plugins', 'add', path.join(home, packed.stdout.trim()), '--json']);
  assert.equal(added.code, null, added.stdout);
  assert.match(
    (await run(['plugins', 'list'])).stdout,
    /build-artifact@1\.0\.0 \(example-builds, builds only\)/,
  );
  const listed = JSON.parse((await run(['plugins', 'list', '--json'])).stdout);
  assert.equal(listed.data.plugins[0].buildsOnly, true);

  const build = approvalArgs.map((arg) => (arg === 'fake' ? 'example-builds' : arg));
  const installed = JSON.parse((await run([...build, '--json'])).stdout);
  assert.equal(installed.data.bundleId, id);
  const unselected = build.slice(0, build.indexOf('--session'));
  const saved = await run([...unselected, '--json'], async ({ command }) =>
    command === 'devices'
      ? { ok: true, data: { devices: [] } }
      : { ok: false, error: { code: 'DEVICE_NOT_FOUND', message: 'fixture' } },
  );
  const { data } = JSON.parse(saved.stdout);
  assert.equal(data.stage, 'built');
  fs.rmSync(path.dirname(data.artifactPath), { recursive: true });

  const refused = await run(['connect', 'example-builds', '--session', 'ci', '--json']);
  assert.deepEqual(refused.calls, []);
  const { error } = JSON.parse(refused.stdout);
  assert.equal(error.details.reason, 'provider-builds-only');
  assert.match(error.hint, /agent-device build --builder example-builds/);
  const unknown = await run(['connect', 'example-typo', '--session', 'ci', '--json']);
  assert.match(JSON.parse(unknown.stdout).error.message, /Supported providers: cloud, proxy\./);
});
