import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { tryAcquireProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { AppError } from '@agent-device/kernel/errors';
import { getProviderPluginDeclaration } from '@agent-device/contracts/provider-plugin-catalog';
import { markPluginsSynced, pluginHome, pluginSource } from '@agent-device/test-kit';
import {
  prepareInstalledPlugins,
  transition,
  withPluginPreparation,
  type SyncEvent,
  type SyncState,
  type SyncStamp,
} from './plugin-sync.ts';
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
const RUNCLOUD = getProviderPluginDeclaration('runcloud')!;
const THIRD_PARTY = '@example/provider';
const LINE = {
  updating: `Updating installed first-party plugins for agent-device ${CORE}.\n`,
  busy: 'Plugin update in progress. Continuing with the installed plugins.\n',
  failed: (reason: string) =>
    `Plugin update failed (${reason}). Retrying on first use after five minutes.\n`,
  denied: 'Cannot access the plugin home for synchronization. Check its permissions.\n',
};

// ---------------------------------------------------------------------------------------------
// transition: the pure table
// ---------------------------------------------------------------------------------------------

const checking: SyncState = { kind: 'checking', core: CORE };
const checked: SyncState = { kind: 'checking', core: CORE, config: 'c1' };
const targets = [{ name: LIMRUN, version: CORE }];
const staging: SyncState = { kind: 'staging', core: CORE, config: 'c1', targets };
const stamp = (record: Partial<SyncStamp>): SyncStamp =>
  ({ core: CORE, config: 'c1', result: 'success', ...record }) as SyncStamp;
const observed = (event: Partial<Extract<SyncEvent, { kind: 'observed' }>>): SyncEvent => ({
  kind: 'observed',
  supported: true,
  config: 'c1',
  now: 1_000,
  ...event,
});
const failedRecord = (failure: string, now: number) => ({
  kind: 'record',
  stamp: stamp({ result: 'failed', failure, expiresAt: now + 5 * 60_000 } as Partial<SyncStamp>),
});
const inspect = { state: checked, effect: { kind: 'inspect' } };

test.each<[string, SyncState, SyncEvent, unknown]>([
  ['a source build', checking, observed({ supported: false }), { state: done('current') }],
  ['no config', checking, observed({ config: undefined }), { state: done('current') }],
  ['a success hit', checking, observed({ stamp: stamp({}) }), { state: done('current') }],
  [
    'a failure inside its cooldown',
    checking,
    observed({ stamp: stamp({ result: 'failed', failure: 'offline', expiresAt: 1_001 }) }),
    { state: done('current') },
  ],
  [
    'an expired failure',
    checking,
    observed({ stamp: stamp({ result: 'failed', failure: 'offline', expiresAt: 1_000 }) }),
    inspect,
  ],
  ['another config file', checking, observed({ stamp: stamp({ config: 'c0' }) }), inspect],
  ['a downgraded core', checking, observed({ stamp: stamp({ core: '0.22.3' }) }), inspect],
  ['a denied read', checking, { kind: 'denied' }, { state: deferred('denied') }],
  [
    'nothing stale',
    checked,
    { kind: 'inspected', config: 'c1', targets: [] },
    { state: done('current'), effect: { kind: 'record', stamp: stamp({}) } },
  ],
  [
    'stale rows',
    checked,
    { kind: 'inspected', config: 'c1', targets },
    { state: staging, effect: { kind: 'stage', targets } },
  ],
  [
    'an unreadable config, recorded so the notice waits five minutes',
    checked,
    { kind: 'failed', failure: 'install failed', now: 7 },
    {
      state: { kind: 'done', outcome: { kind: 'failed', failure: 'install failed' } },
      effect: failedRecord('install failed', 7),
    },
  ],
  [
    'partial staging',
    staging,
    { kind: 'failed', failure: 'release unavailable', now: 10 },
    {
      state: { kind: 'done', outcome: { kind: 'failed', failure: 'release unavailable' } },
      effect: failedRecord('release unavailable', 10),
    },
  ],
  [
    'a validated stage',
    staging,
    { kind: 'validated' },
    { state: staging, effect: { kind: 'publish' } },
  ],
  ['contention at publication', staging, { kind: 'contended' }, { state: deferred('busy') }],
  ['a config change', staging, { kind: 'superseded' }, { state: deferred('superseded') }],
  [
    'a publication',
    staging,
    { kind: 'published', config: 'c2' },
    { state: { kind: 'committed' }, effect: { kind: 'record', stamp: stamp({ config: 'c2' }) } },
  ],
  [
    'a publication another writer already replaced',
    staging,
    { kind: 'published' },
    { state: done('updated') },
  ],
  ['a recorded commit', { kind: 'committed' }, { kind: 'recorded' }, { state: done('updated') }],
  [
    'a commit whose record failed',
    { kind: 'committed' },
    { kind: 'denied' },
    { state: done('updated') },
  ],
])('transition: %s', (_label, state, event, expected) => {
  assert.deepEqual(transition(state, event), expected);
});

function done(kind: 'current' | 'updated'): SyncState {
  return { kind: 'done', outcome: { kind } };
}

function deferred(reason: 'busy' | 'denied' | 'superseded'): SyncState {
  return { kind: 'done', outcome: { kind: 'deferred', reason } };
}

// ---------------------------------------------------------------------------------------------
// The interpreter against a real store, with npm stood in for
// ---------------------------------------------------------------------------------------------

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

/** Records an installation of `name` at `version`, as an earlier CLI left it. */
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

/** Stands in for npm: installs each staged dependency at its exact version. */
function npmInstalls(options: { skip?: string; npmCode?: string; during?: () => void } = {}) {
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, runOptions) => {
    options.during?.();
    if (options.npmCode)
      throw new AppError('COMMAND_FAILED', 'npm install failed', {
        stdout: JSON.stringify({ error: { code: options.npmCode, summary: 'raw npm output' } }),
      });
    const project = runOptions!.cwd!;
    const { dependencies } = JSON.parse(
      fs.readFileSync(path.join(project, 'package.json'), 'utf8'),
    );
    for (const [name, version] of Object.entries(dependencies as Record<string, string>))
      if (name !== options.skip) writePackage(project, name, version);
    return { stdout: '{}', stderr: '', exitCode: 0 };
  });
}

function installs(): number {
  return vi.mocked(runCmd).mock.calls.length;
}

async function prepare(env: NodeJS.ProcessEnv, core = CORE) {
  const lines: string[] = [];
  const outcome = await prepareInstalledPlugins({ env, cwd: '/' }, core, (text) =>
    lines.push(text),
  );
  return { lines, outcome };
}

test('upgrade and downgrade move bare rows in one stage and keep options and old installs', async () => {
  const { home, env } = pluginHome();
  fs.writeFileSync(configPath(home), JSON.stringify({ platform: 'android' }));
  const older = select(home, LIMRUN, '0.22.1', { options: { region: 'eu' } });
  const newer = select(home, WEB, '0.22.3');
  npmInstalls();

  assert.deepEqual(await prepare(env), { lines: [LINE.updating], outcome: { kind: 'updated' } });

  const config = readConfig(home);
  const { installation } = config.plugins[LIMRUN];
  assert.equal(config.platform, 'android');
  assert.deepEqual(config.plugins, {
    [LIMRUN]: { installation, options: { region: 'eu' } },
    [WEB]: { installation },
  });
  assert.deepEqual(installations(home), [installation, newer, older].sort());
  assert.equal(readStamp(home).result, 'success');
  assert.deepEqual((await prepare(env)).lines, []);
  assert.equal(installs(), 1);
});

test('router vendors follow the core, and Run.cloud follows its pinned release', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1', { router: {} });
  // A router stage from before provenance was recorded is bare.
  const legacy = select(home, RUNCLOUD.package, '0.1.0');
  writePackage(path.join(home, 'plugins', legacy), '@agent-device/router', '0.22.1');
  npmInstalls();

  await prepare(env);

  const project = path.join(home, 'plugins', readConfig(home).plugins[LIMRUN].installation);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).dependencies,
    {
      [LIMRUN]: CORE,
      [RUNCLOUD.package]: RUNCLOUD.release,
    },
  );
  assert.deepEqual(readConfig(home).plugins[LIMRUN].router, {});
});

test('pinned, router-pinned, artifact and third-party rows stay; none is added', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1', { version: '0.22.1' });
  select(home, WEB, '0.22.1', { router: { version: '0.22.1' } });
  select(home, '@agent-device/macos', '0.22.1', {
    artifact: { integrity: `sha512-${'b'.repeat(86)}==`, version: '0.22.1' },
  });
  select(home, THIRD_PARTY, '1.0.0');
  const before = fs.readFileSync(configPath(home), 'utf8');
  npmInstalls();

  assert.deepEqual(await prepare(env), { lines: [], outcome: { kind: 'current' } });
  assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
  assert.equal(installs(), 0);
});

test('a failed package publishes nothing, cools down for five minutes, then retries', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  select(home, WEB, '0.22.1');
  const before = fs.readFileSync(configPath(home), 'utf8');
  const kept = installations(home);
  npmInstalls({ skip: WEB });

  assert.deepEqual((await prepare(env)).lines, [LINE.updating, LINE.failed('validation failed')]);
  assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
  assert.deepEqual(installations(home), kept);
  npmInstalls({ npmCode: 'ENOTFOUND' });
  assert.deepEqual((await prepare(env)).lines, []);

  vi.setSystemTime(Date.now() + 5 * 60_000);
  assert.deepEqual((await prepare(env)).lines, [LINE.updating, LINE.failed('offline')]);
  assert.equal(readStamp(home).failure, 'offline');
});

test('a writer holding the store lock at publication leaves the committed rows in use', async () => {
  const { home, env } = pluginHome();
  const installation = select(home, LIMRUN, '0.22.1');
  const kept = installations(home);
  npmInstalls();
  const lock = tryAcquireProcessLock({
    lockDirPath: path.join(fs.realpathSync(home), 'plugins.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  assert.equal(lock.status, 'acquired');
  try {
    assert.deepEqual((await prepare(env)).lines, [LINE.updating, LINE.busy]);
  } finally {
    if (lock.status === 'acquired') await lock.acquisition.release();
  }
  assert.equal(readConfig(home).plugins[LIMRUN].installation, installation);
  assert.deepEqual(installations(home), kept);
});

test('a config edit made while npm runs wins and the stage is discarded', async () => {
  const { home, env } = pluginHome();
  const installation = select(home, LIMRUN, '0.22.1');
  const kept = installations(home);
  npmInstalls({
    during: () => {
      const config = readConfig(home);
      config.plugins[LIMRUN].version = '0.22.1';
      fs.writeFileSync(configPath(home), JSON.stringify(config));
    },
  });

  assert.deepEqual(await prepare(env), {
    lines: [LINE.updating],
    outcome: { kind: 'deferred', reason: 'superseded' },
  });
  assert.deepEqual(readConfig(home).plugins[LIMRUN], { installation, version: '0.22.1' });
  assert.deepEqual(installations(home), kept);
});

test('a commit whose success record cannot be written stays an update', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  npmInstalls({
    during: () => {
      fs.rmSync(path.join(home, 'plugin-sync.json'), { force: true });
      fs.mkdirSync(path.join(home, 'plugin-sync.json', 'occupied'), { recursive: true });
    },
  });

  assert.deepEqual(await prepare(env), { lines: [LINE.updating], outcome: { kind: 'updated' } });
  assert.equal(installations(home).length, 2);
});

test('a home hit costs one stamp read and one config stat, once per invocation', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, CORE);
  markPluginsSynced(home, CORE);
  const host = { env, cwd: '/' };
  const reads = vi.spyOn(fs, 'readFileSync');
  const stats = vi.spyOn(fs, 'statSync');

  await withPluginPreparation(async () => {
    await prepareInstalledPlugins(host, CORE, () => {});
    // Another host object of the same invocation, as a cloud attachment builds, shares it.
    await prepareInstalledPlugins({ ...host }, CORE, () => {});
  });

  assert.deepEqual(
    reads.mock.calls.map(([file]) => path.basename(String(file))),
    ['plugin-sync.json'],
  );
  assert.deepEqual(
    stats.mock.calls.map(([file]) => path.basename(String(file))),
    ['config.json'],
  );
  // Positive control: a stale row is a miss that installs.
  select(home, WEB, '0.22.1');
  npmInstalls();
  assert.deepEqual((await prepare(env)).lines, [LINE.updating]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an unreadable installed manifest defers before npm',
  async () => {
    const { home, env } = pluginHome();
    const installation = select(home, LIMRUN, '0.22.1');
    const manifest = path.join(
      home,
      'plugins',
      installation,
      'node_modules',
      LIMRUN,
      'package.json',
    );
    fs.chmodSync(manifest, 0o000);
    npmInstalls();
    try {
      assert.deepEqual((await prepare(env)).lines, [LINE.denied]);
    } finally {
      fs.chmodSync(manifest, 0o600);
    }
    assert.equal(installs(), 0);
  },
);

test('a writer that throws never ends the preparation', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  npmInstalls();

  const outcome = await prepareInstalledPlugins({ env, cwd: '/' }, CORE, () => {
    throw new Error('stderr closed');
  });

  assert.deepEqual(outcome, { kind: 'updated' });
});

test('a daemon holding the older selection refuses only the changed package', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  select(home, THIRD_PARTY, '1.0.0');
  const guard = createPluginSelectionGuard(await storePluginCandidates(env), env);
  npmInstalls();
  await prepare(env);

  assert.throws(
    () => guard(LIMRUN),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'daemon-plugin-set-stale',
  );
  guard(THIRD_PARTY);
});

test('an explicit plugins update keeps the caller environment, such as an npmrc token', async () => {
  const { home, env } = pluginHome();
  select(home, THIRD_PARTY, '1.0.0', { version: '1.0.0' });
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, options) => {
    writePackage(options!.cwd!, THIRD_PARTY, '1.0.0');
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  await changePlugin('update', THIRD_PARTY, { ...env, NPM_TOKEN: 'registry-token' });

  const [, argv, options] = vi.mocked(runCmd).mock.calls[0]!;
  assert.equal(options?.env?.NPM_TOKEN, 'registry-token');
  assert.equal(argv.includes('--logs-max=0'), false);
});

test('an unresolvable plugin home defers without throwing', async () => {
  assert.deepEqual(await prepare({ AGENT_DEVICE_HOME: 'relative/home' }), {
    lines: [],
    outcome: { kind: 'deferred', reason: 'denied' },
  });
});

test('a config that cannot be read reports once, then waits five minutes', async () => {
  const { home, env } = pluginHome();
  fs.writeFileSync(configPath(home), '{ not json');

  assert.deepEqual((await prepare(env)).lines, [LINE.failed('install failed')]);
  assert.deepEqual((await prepare(env)).lines, []);
});

test('the automatic install keeps npm log and timing files off', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  npmInstalls();
  await prepare(env);
  const argv = vi.mocked(runCmd).mock.calls[0]![1];
  assert.ok(argv.includes('--logs-max=0') && argv.includes('--timing=false'));
});
