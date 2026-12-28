import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { readVersion } from '@agent-device/host-kit/version';
import { markPluginsSynced, pluginHome, pluginSource, selectPlugin } from '@agent-device/test-kit';
import { runCliCapture } from './cli-capture.ts';
import { cloudEnv } from './cli-cloud-session.fixtures.ts';
import { checkout, fakeDevice } from '../cli/commands/__tests__/build.fixtures.ts';
import * as routerPlugins from '../cli/connection/device-router-plugins.ts';

const CORE = '0.22.2';
const LIMRUN = '@agent-device/limrun';
const UPDATING = `Updating installed first-party plugins for agent-device ${CORE}.\n`;

const { primed } = vi.hoisted(() => ({ primed: [] as unknown[] }));

vi.mock('@agent-device/host-kit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/version')>()),
  readVersion: vi.fn(() => CORE),
}));

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn(actual.runCmd) };
});

vi.mock('@agent-device/plugins/connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/plugins/connection')>();
  return {
    ...actual,
    primePluginConnections: async (env: NodeJS.ProcessEnv) => {
      // What the store selects when the first route caches its inventory.
      primed.push(readLimrunInstallation(env.AGENT_DEVICE_HOME!));
      return await actual.primePluginConnections(env);
    },
  };
});

// Catalog and cloud routes stay off the network.
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('offline');
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readVersion).mockReset();
  vi.unstubAllGlobals();
  primed.length = 0;
  vi.mocked(runCmd).mockReset();
});

function readLimrunInstallation(home: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).plugins?.[LIMRUN]
    ?.installation;
}

/** A Limrun plugin left by an older CLI, and an npm that installs this core's release. */
function olderLimrunHome(source = pluginSource('limrun'), released = source) {
  const { home, env } = pluginHome();
  const directory = selectPlugin(home, LIMRUN, source);
  const npm = vi.mocked(runCmd);
  const actual = npm.getMockImplementation()!;
  npm.mockImplementation(async (command, argv, options) => {
    if (command !== 'npm') return await actual(command, argv, options);
    const target = path.join(options!.cwd!, 'node_modules', LIMRUN);
    fs.cpSync(directory, target, { recursive: true });
    fs.writeFileSync(path.join(target, 'plugin.mjs'), released);
    const manifest = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
    fs.writeFileSync(
      path.join(target, 'package.json'),
      JSON.stringify({ ...manifest, version: CORE }),
    );
    return { stdout: '{}', stderr: '', exitCode: 0 };
  });
  return { home, env, previous: readLimrunInstallation(home) };
}

function npmCalls(): number {
  return vi.mocked(runCmd).mock.calls.filter(([command]) => command === 'npm').length;
}

test('a device command syncs first and keeps its JSON stdout clean', async () => {
  const { home, env, previous } = olderLimrunHome();

  const result = await runCliCapture(['session', 'list', '--json'], {
    env,
    defaultResponse: { ok: true, data: { sessions: [] } },
  });

  expect(result.stderr).toContain(UPDATING);
  expect(result.stdout).not.toContain('Updating');
  expect(JSON.parse(result.stdout)).toMatchObject({ success: true });
  expect(readLimrunInstallation(home)).not.toBe(previous);
  expect(npmCalls()).toBe(1);
});

test('the connect preflight primes plugins only after the sync', async () => {
  const { home, env, previous } = olderLimrunHome();

  await runCliCapture(['connect', 'limrun', '--json'], { env });

  const synced = readLimrunInstallation(home);
  expect(synced).toEqual(expect.any(String));
  expect(synced).not.toBe(previous);
  expect(primed[0]).toBe(synced);
});

test.each([
  [['plugins', 'list', '--json']],
  [['help']],
  [['--version']],
  [['connect', 'cloud', 'list', '--json']],
  [['connect', 'list', '--live', '--json']],
  [['connect', 'cloud', '--no-login', '--session', 'ci', '--json']],
  [['close', '--json']],
  [['daemon', 'stop', '--json']],
  [['disconnect', '--json']],
  [['auth', 'status', '--json']],
  [['snapshto', '--json']],
  [['connect', 'bogus', '--session', 'ci', '--json']],
])('%j skips the sync', async (argv) => {
  const { home, env, previous } = olderLimrunHome();

  const result = await runCliCapture(argv, { env });

  expect(result.stderr).not.toContain(UPDATING);
  expect(readLimrunInstallation(home)).toBe(previous);
  expect(npmCalls()).toBe(0);
});

test('one run reads the stamp once on a hit, and a miss installs', async () => {
  const { home, env } = olderLimrunHome();
  markPluginsSynced(home, CORE);
  const reads = vi.spyOn(fs, 'readFileSync');

  await runCliCapture(['session', 'list', '--json'], { env });

  expect(
    reads.mock.calls.filter(([file]) => path.basename(String(file)) === 'plugin-sync.json'),
  ).toHaveLength(1);
  expect(npmCalls()).toBe(0);
  reads.mockRestore();

  // Positive control: the same home without the record installs once.
  fs.rmSync(path.join(home, 'plugin-sync.json'));
  await runCliCapture(['session', 'list', '--json'], { env });
  expect(npmCalls()).toBe(1);
});

test('a providerless hosted connect refuses access before any plugin install', async () => {
  const { home, env, previous } = olderLimrunHome();

  const result = await runCliCapture(
    ['connect', '--platform', 'ios', '--no-login', '--session', 'ci', '--json'],
    {
      env,
    },
  );

  expect(result.code).not.toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ success: false });
  expect(result.stderr).not.toContain(UPDATING);
  expect(readLimrunInstallation(home)).toBe(previous);
  expect(npmCalls()).toBe(0);
});

// The older release builds on the caller's account only, so DeviceRouter finds it too old.
const OLD_BUILDER = pluginSource('limrun', {
  extra: `build: { run: async () => { throw new Error('old plugin ran'); } },`,
});
const NEW_BUILDER = pluginSource('limrun', {
  extra: `build: {
    run: async () => { throw new Error('new plugin ran'); },
    prepareOnMachine: async () => { throw new Error('new plugin ran'); },
  },`,
});
const OWN_ACCOUNT = ['--builder', 'limrun', '--max-build-minutes', '5', '--build-key-env', 'KEY'];

/** An older Limrun plugin, a source checkout, and a DeviceRouter that only quotes. */
async function runBuild(
  argv: string[],
  options: { pinned?: boolean; primed?: boolean; interrupted?: boolean } = {},
) {
  const { home, env, previous } = olderLimrunHome(OLD_BUILDER, NEW_BUILDER);
  if (options.pinned) {
    const config = path.join(home, 'config.json');
    const selection = JSON.parse(fs.readFileSync(config, 'utf8'));
    selection.plugins[LIMRUN].version = '2.0.0';
    fs.writeFileSync(config, JSON.stringify(selection));
  }
  // Ctrl-C while npm runs: the build sees the signal, and npm exits with an error.
  if (options.interrupted) {
    const npm = vi.mocked(runCmd);
    const install = npm.getMockImplementation()!;
    npm.mockImplementation(async (command, args, spawn) => {
      if (command !== 'npm') return await install(command, args, spawn);
      process.listeners('SIGINT').at(-1)!('SIGINT');
      throw new Error('npm interrupted');
    });
  }
  // As a connected session does before the command runs.
  if (options.primed)
    await (await import('@agent-device/plugins/connection')).primePluginConnections(env);
  vi.spyOn(routerPlugins, 'ensureDeviceRouterPlugins').mockResolvedValue(undefined);
  const offer = { quoteId: 'quote', builder: 'limrun', funding: 'credit', maxMinutes: 30 };
  const fetched = vi.fn(async (url: URL) => {
    if (!url.pathname.endsWith('/quote')) throw new Error('offline');
    return Response.json({ builders: [{ ...offer, routerUsdMicros: 1_250_000 }] });
  });
  vi.stubGlobal('fetch', fetched);
  const { AGENT_DEVICE_SESSION: _, ...cloud } = cloudEnv();
  const { cwd } = checkout({ app: 'source' });
  const device = fakeDevice('auto');
  const result = await runCliCapture(['build', '--platform', 'ios', ...argv, '--json'], {
    cwd,
    env: { ...env, ...cloud, KEY: 'build-account-key' },
    sendToDaemon: device.deviceTransport,
  });
  const requests = fetched.mock.calls.map(([url]) => url.pathname);
  const body = JSON.parse(result.stdout);
  return { ...result, home, previous, body, requests, deviceCalls: device.calls };
}

test.each([
  ['a DeviceRouter login', [], false],
  ['a DeviceRouter login on a loaded store', [], true],
  ['--builder', OWN_ACCOUNT, false],
  ['--builder on a loaded store', OWN_ACCOUNT, true],
])('an approved build with %s syncs, then uses the new plugin', async (_, argv, primed) => {
  const { body, stderr, home, previous } = await runBuild(['--send-source', ...argv], { primed });

  expect(stderr).toContain(UPDATING);
  expect(body.error.message).toContain('new plugin ran');
  expect(readLimrunInstallation(home)).not.toBe(previous);
  expect(npmCalls()).toBe(1);
});

test.each([
  ['a preview', []],
  ['a mistyped --builder', ['--send-source', '--builder', 'limrn', ...OWN_ACCOUNT.slice(2)]],
  ['a build refused at the quote', ['--send-source', '--max-usd', '0.5']],
])('%s does not run npm', async (_, argv) => {
  const { home, previous } = await runBuild(argv);

  expect(readLimrunInstallation(home)).toBe(previous);
  expect(npmCalls()).toBe(0);
});

test('a pinned plugin that is too old names the command that replaces it', async () => {
  const { body } = await runBuild(['--send-source'], { pinned: true });

  expect(body.error.message).toContain('too old');
  expect(body.error.hint).toBe('Run agent-device plugins add @agent-device/limrun and retry.');
  expect(npmCalls()).toBe(0);
});

test('a source build names an explicit release for a plugin that is too old', async () => {
  vi.mocked(readVersion).mockReturnValue('0.22.18-dev');
  const { body } = await runBuild(['--send-source'], { pinned: true });

  expect(body.error.hint).toBe(
    'Run agent-device plugins add @agent-device/limrun@nightly-0.22 and retry.',
  );
});

test.each([
  ['a DeviceRouter login', [], 'Build canceled. No machine was started.'],
  ['--builder', OWN_ACCOUNT, 'Build canceled.'],
])('Ctrl-C during the sync of a build with %s cancels it', async (_, argv, message) => {
  const { body, home, previous, requests, deviceCalls } = await runBuild(
    ['--send-source', ...argv],
    { interrupted: true },
  );

  expect(body.error.message).toBe(message);
  expect(body.error.details.reason).toBe('build_canceled');
  expect(readLimrunInstallation(home)).toBe(previous);
  expect(fs.existsSync(path.join(home, 'plugin-sync.json'))).toBe(false);
  expect(requests.filter((route) => !route.endsWith('/quote'))).toEqual([]);
  expect(deviceCalls).toEqual([]);
});
