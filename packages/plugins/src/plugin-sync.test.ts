import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { tryAcquireProcessLock } from '@agent-device/host-kit/file';
import {
  bindDaemonIdentityObserver,
  bindDarwinIdentityObserver,
  readCurrentOwnerIdentity,
  readProcessStartTime,
  runWithDarwinIdentityScope,
} from '@agent-device/host-kit/process';

/** The observer shape the identity hook accepts, derived from the bind function. */
type IdentityObserver = Parameters<typeof bindDarwinIdentityObserver>[0];
import { getProviderPluginDeclaration } from '@agent-device/contracts/provider-plugin-catalog';
import { PLUGIN_REASONS } from './contract.ts';
import { markPluginsSynced, pluginHome, pluginSource, selectPlugin } from '@agent-device/test-kit';
import {
  bindDarwinIdentityReader,
  decide,
  prepareInstalledPlugins,
  resolveDarwinIdentityReader,
  withPluginPreparation,
  withPluginLaunchLock,
  type SyncStamp,
} from './plugin-sync.ts';
import { changePlugin, createPluginSelectionGuard, storePluginCandidates } from './store.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});
// A cold launch coordinates only on a published core.
vi.mock('@agent-device/host-kit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/version')>()),
  readVersion: () => '0.22.2',
}));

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

const key = { core: CORE, config: 'c1' };
const stamp = (record: Partial<SyncStamp>): SyncStamp =>
  ({ ...key, result: 'success', ...record }) as SyncStamp;
const failedAt = (expiresAt: number) =>
  stamp({ result: 'failed', failure: 'offline', expiresAt } as Partial<SyncStamp>);

test.each<[string, SyncStamp | undefined, 'hit' | 'inspect']>([
  ['no record', undefined, 'inspect'],
  ['a success for this core and config file', stamp({}), 'hit'],
  ['a failure inside its cooldown', failedAt(1_001), 'hit'],
  ['an expired failure', failedAt(1_000), 'inspect'],
  ['a replaced config file', stamp({ config: 'c0' }), 'inspect'],
  ['a downgraded core', stamp({ core: '0.22.3' }), 'inspect'],
  ['an upgraded core', stamp({ core: '0.22.1' }), 'inspect'],
])('decide: %s', (_label, record, expected) => {
  assert.equal(decide(record, key, 1_000), expected);
});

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
function npmInstalls(
  options: { skip?: string; npmCode?: string; during?: () => void; abort?: AbortController } = {},
) {
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, runOptions) => {
    options.during?.();
    if (options.abort) {
      options.abort.abort();
      throw new Error('npm stopped');
    }
    if (options.npmCode)
      throw Object.assign(new Error('npm install failed'), {
        details: {
          stdout: JSON.stringify({ error: { code: options.npmCode, summary: 'raw npm output' } }),
        },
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
  const result = await prepareInstalledPlugins(
    { env },
    { core, write: (text) => lines.push(text) },
  );
  // The bound config identity is checked through the stamp, not here.
  const { config: _config, ...outcome } = result as typeof result & { config?: string };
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
    await prepareInstalledPlugins(host, { core: CORE, write: () => {} });
    // Another host object of the same invocation, as a cloud attachment builds, shares it.
    await prepareInstalledPlugins({ ...host }, { core: CORE, write: () => {} });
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

  const outcome = await prepareInstalledPlugins(
    { env },
    {
      core: CORE,
      write: () => {
        throw new Error('stderr closed');
      },
    },
  );

  assert.equal(outcome.kind, 'updated');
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
      (error as { details?: { reason?: unknown } }).details?.reason === 'daemon-plugin-set-stale',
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

test('another sync holding the plugin-sync lock leaves the committed rows in use', async () => {
  const { home, env } = pluginHome();
  const installation = select(home, LIMRUN, '0.22.1');
  npmInstalls();
  const lock = tryAcquireProcessLock({
    lockDirPath: path.join(fs.realpathSync(home), 'plugin-sync.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  assert.equal(lock.status, 'acquired');
  try {
    assert.deepEqual((await prepare(env)).lines, [LINE.busy]);
  } finally {
    if (lock.status === 'acquired') await lock.acquisition.release();
  }
  assert.equal(readConfig(home).plugins[LIMRUN].installation, installation);
  assert.equal(installs(), 0);
});

test('an interrupted install discards its stage and records nothing', async () => {
  const { home, env } = pluginHome();
  const installation = select(home, LIMRUN, '0.22.1');
  const kept = installations(home);
  const abort = new AbortController();
  npmInstalls({ abort });

  const result = await prepareInstalledPlugins(
    { env },
    { core: CORE, signal: abort.signal, write: () => {} },
  );

  assert.deepEqual(result, { kind: 'deferred', reason: 'canceled' });
  assert.equal(readConfig(home).plugins[LIMRUN].installation, installation);
  assert.deepEqual(installations(home), kept);
  assert.equal(fs.existsSync(path.join(home, 'plugin-sync.json')), false);
});

test('a cold launch waits for a sync another process holds, then proceeds', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, '0.22.1');
  const lock = tryAcquireProcessLock({
    lockDirPath: path.join(fs.realpathSync(home), 'plugin-sync.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  assert.equal(lock.status, 'acquired');
  const order: string[] = [];
  const launch = withPluginLaunchLock(env, async () => order.push('launch'));
  await new Promise((resolve) => setImmediate(resolve));
  order.push('sync committed');
  if (lock.status === 'acquired') await lock.acquisition.release();
  await launch;
  assert.deepEqual(order, ['sync committed', 'launch']);
});

test('a launch on a home already synced for this core skips the lock', async () => {
  const { home, env } = pluginHome();
  select(home, LIMRUN, CORE);
  markPluginsSynced(home, CORE);
  const lock = tryAcquireProcessLock({
    lockDirPath: path.join(fs.realpathSync(home), 'plugin-sync.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  try {
    assert.equal(await withPluginLaunchLock(env, async () => 'launched'), 'launched');
  } finally {
    if (lock.status === 'acquired') await lock.acquisition.release();
  }
});

/**
 * The one fixed plugin module every positive selection installs: the factory reads the birth from
 * the selection's options, so no test builds source from a value.
 */
const IDENTITY_PLUGIN_SOURCE = `export default ({ birth }) => ({
  apiVersion: 3,
  contributes: [
    {
      kind: 'darwin-identity',
      createObserver: () => ({
        observe: () => ({
          status: 'found',
          errno: '',
          state: 'S',
          birth,
          command: null,
          commandOutcome: 'read',
          commandErrno: '',
        }),
        list: () => [],
      }),
    },
  ],
});`;

const IDENTITY_CLAIMS = { apiVersion: 3, darwinIdentity: true };
const BIRTH_A = '1797717675:293870';
const BIRTH_B = '1797717676:293871';
const PROBE_PID = 4_242_424;

/** A plugin home whose selection is the fixed plugin answering `birth` from its options. */
function selectedIdentityHome(birth: string): ReturnType<typeof pluginHome> {
  const selected = pluginHome();
  selectPlugin(selected.home, '@agent-device/darwin-identity', IDENTITY_PLUGIN_SOURCE, {
    claims: IDENTITY_CLAIMS,
    selectionOptions: { birth },
  });
  return selected;
}

/** Reads the start token inside an invocation scope bound to the resolved observer. */
async function scopedStartToken(observer: IdentityObserver | undefined): Promise<string | null> {
  return await runWithDarwinIdentityScope(async () => {
    await bindDarwinIdentityObserver(observer);
    return readProcessStartTime(PROBE_PID);
  });
}

describe('the darwin identity reader', () => {
  // The reader answers only on a Darwin host, and the store/reader logic is pure JavaScript, so
  // pinning the platform in-process exercises the real store and stub selection on every host.
  // The pin never crosses a real process call: a process-table fallback runs the host's own ps.
  const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'darwin' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', hostPlatform);
  });

  test('the reader resolves a selection installed after its first call missed it', async () => {
    const { home, env } = pluginHome();
    assert.equal(await resolveDarwinIdentityReader(env), undefined, 'no selection, no observer');
    selectPlugin(home, '@agent-device/darwin-identity', IDENTITY_PLUGIN_SOURCE, {
      claims: IDENTITY_CLAIMS,
      selectionOptions: { birth: BIRTH_A },
    });
    assert.equal(
      await scopedStartToken(await resolveDarwinIdentityReader(env)),
      `macos:${BIRTH_A}`,
    );
  });

  test('reads follow the resolved observer, and returning to a home restores its observer', async () => {
    const a = selectedIdentityHome(BIRTH_A);
    const b = selectedIdentityHome(BIRTH_B);
    assert.equal(
      await scopedStartToken(await resolveDarwinIdentityReader(a.env)),
      `macos:${BIRTH_A}`,
    );
    assert.equal(
      await scopedStartToken(await resolveDarwinIdentityReader(b.env)),
      `macos:${BIRTH_B}`,
    );
    assert.equal(
      await scopedStartToken(await resolveDarwinIdentityReader(a.env)),
      `macos:${BIRTH_A}`,
      'the unchanged home is restored',
    );
  });

  test('a home with no selection, a broken plugin, or a malformed config answers nothing', async () => {
    const a = selectedIdentityHome(BIRTH_A);
    assert.equal(
      await scopedStartToken(await resolveDarwinIdentityReader(a.env)),
      `macos:${BIRTH_A}`,
    );
    const broken = pluginHome();
    selectPlugin(
      broken.home,
      '@agent-device/darwin-identity',
      `export default () => ({
        apiVersion: 3,
        contributes: [{ kind: 'darwin-identity', createObserver: () => { throw new Error('addon never built'); } }],
      });`,
      { claims: IDENTITY_CLAIMS },
    );
    // A broken install is not a silent fall back: one stderr line names the plugin, and the
    // thrown plugin text never reaches it.
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    assert.equal(
      await resolveDarwinIdentityReader(broken.env),
      undefined,
      'a broken plugin answers no observer',
    );
    assert.equal(stderr.mock.calls.length, 1);
    const warning = String(stderr.mock.calls[0]?.[0]);
    assert.match(warning, /@agent-device\/darwin-identity/);
    assert.doesNotMatch(warning, /addon never built/);
    const empty = pluginHome();
    assert.equal(
      await resolveDarwinIdentityReader(empty.env),
      undefined,
      'a home without a selection answers no observer',
    );
    assert.equal(stderr.mock.calls.length, 1, 'no selection is not a failure to report');
    fs.writeFileSync(path.join(a.home, 'config.json'), '{not json');
    assert.equal(
      await resolveDarwinIdentityReader(a.env),
      undefined,
      'a malformed config answers no observer',
    );
    assert.equal(await scopedStartToken(undefined), null, 'nothing inherits the earlier observer');
  });

  const FIXED_IDENTITY_WARNING =
    'The @agent-device/darwin-identity plugin could not load its identity reader; identity reads answer from the process table.\n';

  test('an invalid package or contract answers nothing and warns one fixed line, naming no plugin text', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // Each case is a selected package the shared rules refuse. The warning is the one fixed line —
    // it names the plugin and carries none of the text the plugin threw or never threw.
    const cases = [
      {
        label: 'a package whose metadata is not the selected package',
        source: IDENTITY_PLUGIN_SOURCE,
        options: {
          claims: IDENTITY_CLAIMS,
          manifest: { name: 'some-other-plugin' },
          selectionOptions: { birth: BIRTH_A },
        },
      },
      {
        label: 'a factory answering a contract version this host does not speak',
        source: `export default () => ({ apiVersion: 2, contributes: [{ kind: 'darwin-identity', createObserver: () => ({ observe: () => { throw new Error('secret internal detail'); }, list: () => [] }) }] });`,
        options: { claims: IDENTITY_CLAIMS },
      },
      {
        label: 'a package declaring no darwin-identity claim',
        source: IDENTITY_PLUGIN_SOURCE,
        options: { claims: { apiVersion: 3 }, selectionOptions: { birth: BIRTH_A } },
      },
      {
        // The observer is valid, so the refusal can only be the duplicate-claim rule — never
        // the observer's shape standing in for it.
        label: 'a factory declaring the same claim twice',
        source: `const identity = { kind: 'darwin-identity', createObserver: () => ({ observe: () => ({ status: 'released' }), list: () => [] }) };
export default () => ({ apiVersion: 3, contributes: [identity, identity] });`,
        options: { claims: IDENTITY_CLAIMS },
      },
      {
        // The identity contribution and the provider contribution are each valid on their own,
        // so the refusal can only be the declaration mismatch.
        label: 'a factory answering a claim its metadata never declared',
        source: `const identity = { kind: 'darwin-identity', createObserver: () => ({ observe: () => ({ status: 'released' }), list: () => [] }) };
export default () => ({ apiVersion: 3, contributes: [identity, { kind: 'provider', provider: 'example', credentials: { variables: [] }, setup: () => ({}) }] });`,
        options: { claims: IDENTITY_CLAIMS },
      },
      {
        label: 'a darwin-identity contribution carrying no createObserver',
        source: `export default () => ({ apiVersion: 3, contributes: [{ kind: 'darwin-identity' }] });`,
        options: { claims: IDENTITY_CLAIMS },
      },
      {
        // An async factory's rejection is this loader's failure: awaiting it inside the catch
        // keeps it from surfacing as an unhandled rejection.
        label: 'a factory whose observer promise rejects',
        source: `export default () => ({ apiVersion: 3, contributes: [{ kind: 'darwin-identity', createObserver: () => Promise.reject(new Error('secret addon fault')) }] });`,
        options: { claims: IDENTITY_CLAIMS },
      },
    ] as const;

    for (const [index, item] of cases.entries()) {
      const home = pluginHome();
      selectPlugin(home.home, '@agent-device/darwin-identity', item.source, item.options);
      assert.equal(await resolveDarwinIdentityReader(home.env), undefined, item.label);
      assert.equal(stderr.mock.calls.length, index + 1, item.label);
      assert.equal(String(stderr.mock.calls[index]?.[0]), FIXED_IDENTITY_WARNING, item.label);
    }
  });

  test('the extra provider claim is valid on its own: only the declaration mismatch refuses it', async () => {
    const { validateAgentDevicePlugin } = await import('./validate.ts');
    const { assertClaimsMatchDeclaration } = await import('./registry.ts');
    const claims = validateAgentDevicePlugin({
      apiVersion: 3,
      contributes: [
        { kind: 'darwin-identity', createObserver: () => ({}) },
        {
          kind: 'provider',
          provider: 'example',
          credentials: { variables: [] },
          setup: () => ({}),
        },
      ],
    });
    assertClaimsMatchDeclaration(claims, '@agent-device/darwin-identity', claims);
    assert.throws(
      () =>
        assertClaimsMatchDeclaration(
          [{ kind: 'darwin-identity', id: 'process' }],
          '@agent-device/darwin-identity',
          claims,
        ),
      (error: unknown) =>
        (error as { details?: { reason?: string } }).details?.reason ===
        PLUGIN_REASONS.invalidPlugin.reason,
    );
  });

  test('bound invocation scopes answer their own selection, and the daemon binding survives them', async () => {
    const a = selectedIdentityHome(BIRTH_A);
    const b = selectedIdentityHome(BIRTH_B);
    const empty = pluginHome();
    const daemonObserver = await resolveDarwinIdentityReader(a.env);
    assert.ok(daemonObserver, 'the daemon binding has an observer to hold');
    try {
      await bindDaemonIdentityObserver(daemonObserver);
      // Two invocation scopes bind through the real reader; a shared counter releases both
      // only after both bindings have landed, and neither reads before the other has bound.
      let arrivals = 0;
      let releaseBarrier: () => void = () => {};
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const scopedRead = (env: NodeJS.ProcessEnv): Promise<string | null> =>
        runWithDarwinIdentityScope(async () => {
          await bindDarwinIdentityReader(env);
          arrivals += 1;
          if (arrivals === 2) releaseBarrier();
          await barrier;
          return readProcessStartTime(PROBE_PID);
        });
      const [readA, readB] = await Promise.all([scopedRead(a.env), scopedRead(b.env)]);
      assert.equal(readA, `macos:${BIRTH_A}`);
      assert.equal(readB, `macos:${BIRTH_B}`);
      assert.equal(
        await runWithDarwinIdentityScope(async () => {
          await bindDarwinIdentityReader(empty.env);
          return readProcessStartTime(PROBE_PID);
        }),
        null,
        'the empty scope under the active daemon binding answers the process table',
      );
      assert.equal(
        readProcessStartTime(PROBE_PID),
        `macos:${BIRTH_A}`,
        'the daemon binding remains after the invocation scopes',
      );
    } finally {
      await bindDaemonIdentityObserver(undefined);
    }
  });
});
