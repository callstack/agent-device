import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { markPluginsSynced, pluginHome, pluginSource, selectPlugin } from '@agent-device/test-kit';
import { runCliCapture } from './cli-capture.ts';

const CORE = '0.22.2';
const LIMRUN = '@agent-device/limrun';
const UPDATING = `Updating installed first-party plugins for agent-device ${CORE}.\n`;

const { primed } = vi.hoisted(() => ({ primed: [] as unknown[] }));

vi.mock('@agent-device/host-kit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/version')>()),
  readVersion: () => CORE,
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
  vi.unstubAllGlobals();
  primed.length = 0;
  vi.mocked(runCmd).mockReset();
});

function readLimrunInstallation(home: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).plugins?.[LIMRUN]
    ?.installation;
}

/** A Limrun plugin left by an older CLI, and an npm that installs this core's release. */
function olderLimrunHome() {
  const { home, env } = pluginHome();
  const directory = selectPlugin(home, LIMRUN, pluginSource('limrun'));
  const npm = vi.mocked(runCmd);
  const actual = npm.getMockImplementation()!;
  npm.mockImplementation(async (command, argv, options) => {
    if (command !== 'npm') return await actual(command, argv, options);
    const target = path.join(options!.cwd!, 'node_modules', LIMRUN);
    fs.cpSync(directory, target, { recursive: true });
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
