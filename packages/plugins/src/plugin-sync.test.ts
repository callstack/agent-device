import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { tryAcquireProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { AppError } from '@agent-device/kernel/errors';
import { pluginHome, pluginSource } from '@agent-device/test-kit';
import { syncInstalledPlugins } from './plugin-sync.ts';
import { changePlugin, createPluginSelectionGuard, storePluginCandidates } from './store.ts';

vi.mock('@agent-device/host-kit/command', () => ({ runCmd: vi.fn() }));
afterEach(() => {
  vi.mocked(runCmd).mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const CORE = '0.22.2';
const LIMRUN = '@agent-device/limrun';
const WEB = '@agent-device/web';
const THIRD_PARTY = '@example/provider';
const LINE = {
  updating: `Updating installed first-party plugins for agent-device ${CORE}.\n`,
  busy: 'Plugin update in progress. Continuing with the installed plugins.\n',
  failed: (reason: string) =>
    `Plugin update failed (${reason}). Retrying on first use after five minutes.\n`,
  denied: 'Cannot access the plugin home for synchronization. Check its permissions.\n',
};

function configPath(home: string) {
  return path.join(home, 'config.json');
}

function readConfig(home: string) {
  return JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
}

function readStamp(home: string) {
  return JSON.parse(fs.readFileSync(path.join(home, 'plugin-sync.json'), 'utf8'));
}

function writePackage(project: string, name: string, version: string) {
  const directory = path.join(project, 'node_modules', name);
  const provider = name.split('/').pop()!;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name,
      version,
      type: 'module',
      engines: { node: '>=22.12' },
      'agent-device': { apiVersion: 3, provider },
      exports: { './agent-device': { import: './plugin.mjs' } },
    }),
  );
  fs.writeFileSync(path.join(directory, 'plugin.mjs'), pluginSource(provider));
}

/** Records an installation of `name` at `version` in the store, as an earlier CLI left it. */
function select(home: string, name: string, version: string, extra: Record<string, unknown> = {}) {
  const installation = crypto.randomUUID();
  writePackage(path.join(home, 'plugins', installation), name, version);
  const config = fs.existsSync(configPath(home)) ? readConfig(home) : {};
  config.plugins = { ...config.plugins, [name]: { installation, ...extra } };
  fs.writeFileSync(configPath(home), JSON.stringify(config));
  return installation;
}

function installations(home: string) {
  return fs.readdirSync(path.join(home, 'plugins')).sort();
}

/** Stands in for npm: installs the staged dependencies and writes their lockfile. */
function npmInstalls(options: { skip?: string; npmCode?: string } = {}) {
  vi.mocked(runCmd).mockImplementation(async (command, argv, runOptions) => {
    assert.equal(command, 'npm');
    assert.ok(argv.includes('--ignore-scripts'));
    assert.ok(argv.includes('--strict-ssl=true'));
    assert.equal(runOptions?.env?.AGENT_DEVICE_CLOUD_TOKEN, undefined);
    if (options.npmCode)
      throw new AppError('COMMAND_FAILED', 'npm install failed', {
        stdout: JSON.stringify({ error: { code: options.npmCode, summary: 'raw npm output' } }),
      });
    const project = runOptions!.cwd!;
    const { dependencies } = JSON.parse(
      fs.readFileSync(path.join(project, 'package.json'), 'utf8'),
    );
    const packages: Record<string, unknown> = { '': { dependencies } };
    for (const [name, version] of Object.entries(dependencies as Record<string, string>)) {
      if (name === options.skip) continue;
      writePackage(project, name, version);
      packages[`node_modules/${name}`] = {
        version,
        resolved: `https://registry.npmjs.org/${name}/-/plugin-${version}.tgz`,
        integrity: `sha512-${'a'.repeat(86)}==`,
      };
    }
    fs.writeFileSync(
      path.join(project, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages }),
    );
    return { stdout: '{}', stderr: '', exitCode: 0 };
  });
}

async function sync(env: NodeJS.ProcessEnv, core = CORE): Promise<string[]> {
  const lines: string[] = [];
  await syncInstalledPlugins(
    { ...env, AGENT_DEVICE_CLOUD_TOKEN: 'cloud-credential' },
    core,
    (text) => lines.push(text),
  );
  return lines;
}

test('upgrade and downgrade move bare first-party selections to the core release', async () => {
  const { home, env } = pluginHome();
  fs.writeFileSync(configPath(home), JSON.stringify({ platform: 'android' }));
  const older = select(home, LIMRUN, '0.22.1', { options: { region: 'eu' } });
  const newer = select(home, WEB, '0.22.3');
  npmInstalls();

  assert.deepEqual(await sync(env), [LINE.updating]);

  const config = readConfig(home);
  assert.equal(config.platform, 'android');
  const installation = config.plugins[LIMRUN].installation;
  assert.deepEqual(config.plugins, {
    [LIMRUN]: { installation, options: { region: 'eu' } },
    [WEB]: { installation },
  });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(home, 'plugins', installation, 'package.json'), 'utf8'))
      .dependencies,
    { [LIMRUN]: CORE, [WEB]: CORE },
  );
  // Live readers keep the installations they opened.
  assert.deepEqual(installations(home), [installation, newer, older].sort());
  assert.equal(readStamp(home).state, 'synced');
  if (process.platform !== 'win32')
    assert.equal(fs.statSync(path.join(home, 'plugin-sync.json')).mode & 0o077, 0);

  assert.deepEqual(await sync(env), []);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 1);
});

test('pinned, ranged, tagged, artifact and third-party selections stay, and none is added', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1', { version: '0.22.1' });
  select(home, WEB, '0.22.1', { version: '^0.22.0' });
  select(home, '@agent-device/replay', '0.22.1', { version: 'nightly-0.22' });
  select(home, '@agent-device/macos', '0.22.1', {
    artifact: { integrity: `sha512-${'b'.repeat(86)}==`, version: '0.22.1' },
  });
  select(home, THIRD_PARTY, '1.0.0');
  const before = fs.readFileSync(configPath(home), 'utf8');
  npmInstalls();

  assert.deepEqual(await sync(env), []);

  assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
  assert.equal(readStamp(home).state, 'synced');
});

test('a removed selection is not installed again', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  select(home, WEB, '0.22.1');
  await changePlugin('remove', WEB, env, CORE);
  npmInstalls();

  assert.deepEqual(await sync(env), [LINE.updating]);

  const config = readConfig(home);
  assert.deepEqual(Object.keys(config.plugins), [LIMRUN]);
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(
        path.join(home, 'plugins', config.plugins[LIMRUN].installation, 'package.json'),
        'utf8',
      ),
    ).dependencies,
    { [LIMRUN]: CORE },
  );
});

test('two simultaneous CLIs install once', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  npmInstalls();

  const lines = await Promise.all([sync(env), sync(env)]);

  assert.deepEqual(lines.flat(), [LINE.updating]);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 1);
});

test('a writer holding the lock leaves the installed plugins in use', async () => {
  const { home, env } = pluginHome();
  const installation = select(home, LIMRUN, '0.22.1');
  npmInstalls();
  const lock = tryAcquireProcessLock({
    lockDirPath: path.join(fs.realpathSync(home), 'plugins.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  assert.equal(lock.status, 'acquired');
  try {
    assert.deepEqual(await sync(env), [LINE.busy]);
  } finally {
    if (lock.status === 'acquired') await lock.acquisition.release();
  }
  assert.equal(readConfig(home).plugins[LIMRUN].installation, installation);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test.each([
  ['ENOTFOUND', 'offline'],
  ['ETARGET', 'release unavailable'],
  ['EINTEGRITY', 'install failed'],
])('npm %s keeps every pointer and retries after five minutes', async (npmCode, reason) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  select(home, WEB, '0.22.1');
  const before = fs.readFileSync(configPath(home), 'utf8');
  const kept = installations(home);
  npmInstalls({ npmCode });

  assert.deepEqual(await sync(env), [LINE.updating, LINE.failed(reason)]);
  assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
  assert.deepEqual(installations(home), kept);

  assert.deepEqual(await sync(env), []);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 1);

  vi.setSystemTime(Date.now() + 5 * 60_000);
  npmInstalls();
  assert.deepEqual(await sync(env), [LINE.updating]);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 2);
});

test('a failed second package discards the whole stage', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  select(home, WEB, '0.22.1');
  const before = fs.readFileSync(configPath(home), 'utf8');
  const kept = installations(home);
  npmInstalls({ skip: WEB });

  assert.deepEqual(await sync(env), [LINE.updating, LINE.failed('validation failed')]);

  assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
  assert.deepEqual(installations(home), kept);
});

test('an insecure registry override is refused before npm runs', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  npmInstalls();

  assert.deepEqual(await sync({ ...env, npm_config_registry: 'http://registry.example.test/' }), [
    LINE.updating,
    LINE.failed('validation failed'),
  ]);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a home the user cannot write defers installation',
  async () => {
    const { home, env } = pluginHome();
    const installation = select(home, LIMRUN, '0.22.1');
    npmInstalls();
    fs.chmodSync(home, 0o500);
    try {
      assert.deepEqual(await sync(env), [LINE.denied]);
    } finally {
      fs.chmodSync(home, 0o700);
    }
    assert.equal(readConfig(home).plugins[LIMRUN].installation, installation);
    assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
  },
);

test('a crash after the commit restores the stamp without reinstalling', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  npmInstalls();
  await sync(env);
  const committed = readConfig(home).plugins[LIMRUN].installation;
  fs.rmSync(path.join(home, 'plugin-sync.json'));

  assert.deepEqual(await sync(env), []);

  assert.equal(readConfig(home).plugins[LIMRUN].installation, committed);
  assert.equal(readStamp(home).state, 'synced');
  assert.equal(vi.mocked(runCmd).mock.calls.length, 1);
});

test('an attempt a crashed writer left waits for its deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  const stat = fs.statSync(configPath(home), { bigint: true });
  fs.writeFileSync(
    path.join(home, 'plugin-sync.json'),
    JSON.stringify({
      schema: 1,
      core: CORE,
      config: `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`,
      state: 'attempt',
      retryAtMs: Date.now() + 60_000,
    }),
  );
  npmInstalls();

  assert.deepEqual(await sync(env), []);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);

  vi.setSystemTime(Date.now() + 60_000);
  assert.deepEqual(await sync(env), [LINE.updating]);
});

test('a daemon holding the older selection refuses only the changed package', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  select(home, THIRD_PARTY, '1.0.0');
  const guard = createPluginSelectionGuard(await storePluginCandidates(env), env);
  npmInstalls();
  await sync(env);

  assert.throws(
    () => guard(LIMRUN),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'daemon-plugin-set-stale' &&
      error.details.hint ===
        'Finish your sessions and restart the daemon on its host, then retry the original invocation with all its arguments.',
  );
  guard(THIRD_PARTY);
});

test('a matching home costs one stamp read and one config stat', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, CORE);
  npmInstalls();
  await sync(env);
  const reads = vi.spyOn(fs, 'readFileSync');
  const stats = vi.spyOn(fs, 'statSync');
  const directories = vi.spyOn(fs, 'mkdirSync');

  assert.deepEqual(await sync(env), []);

  assert.deepEqual(
    reads.mock.calls.map(([file]) => path.basename(String(file))),
    ['plugin-sync.json'],
  );
  assert.deepEqual(
    stats.mock.calls.map(([file]) => path.basename(String(file))),
    ['config.json'],
  );
  assert.equal(directories.mock.calls.length, 0);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);

  // Positive control: a stale selection is a miss that installs.
  select(home, WEB, '0.22.1');
  assert.deepEqual(await sync(env), [LINE.updating]);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 1);
});

test('client and daemon homes sync independently', async () => {
  const client = pluginHome();
  const daemon = pluginHome();
  select(client.home, LIMRUN, '0.22.1');
  select(daemon.home, LIMRUN, '0.22.1');
  const daemonConfig = fs.readFileSync(configPath(daemon.home), 'utf8');
  npmInstalls();

  assert.deepEqual(await sync(client.env), [LINE.updating]);

  assert.equal(fs.readFileSync(configPath(daemon.home), 'utf8'), daemonConfig);
  assert.equal(fs.existsSync(path.join(daemon.home, 'plugin-sync.json')), false);
});

test('source builds and homes without a config skip the sync', async () => {
  const { home, env } = pluginHome();
  assert.deepEqual(await sync(env), []);
  select(home, LIMRUN, '0.22.1');
  assert.deepEqual(await sync(env, '0.22.3-dev'), []);
  assert.equal(fs.existsSync(path.join(home, 'plugin-sync.json')), false);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});
