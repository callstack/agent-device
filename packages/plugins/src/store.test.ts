import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { tryAcquireProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { AppError } from '@agent-device/kernel/errors';
import {
  changePlugin,
  installInProject,
  listPlugins,
  createPluginSelectionGuard,
  storePluginCandidates,
} from './store.ts';
import { pluginHome, selectPlugin, pluginSource } from '@agent-device/test-kit';
import { deviceRouterVendorVersions } from '@agent-device/contracts/plugin-installation';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});
afterEach(() => vi.mocked(runCmd).mockReset());

const packageName = '@example/provider';
function readPluginConfig(env: NodeJS.ProcessEnv) {
  const file = path.join(env.AGENT_DEVICE_HOME!, 'config.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

function installedPlugins(env: NodeJS.ProcessEnv) {
  const home = env.AGENT_DEVICE_HOME!;
  return Object.entries(readPluginConfig(env).plugins ?? {}).map(([name, selection]) => {
    const { installation, options } = selection as { installation: string; options?: unknown };
    return {
      name,
      selection: { installation, options },
      directory: path.join(home, 'plugins', installation, 'node_modules', name),
    };
  });
}

/** Stands in for `npm install`: writes a v2 plugin package into the staged project. */
function installFixture(name = packageName, provider = 'example', version = '1.2.3') {
  vi.mocked(runCmd).mockImplementation(async (command, argv, options) => {
    assert.equal(command, 'npm');
    assert.equal(argv[argv.indexOf('--prefix') + 1], options!.cwd);
    assert.ok(argv.includes('--global=false'));
    assert.ok(argv.includes('--ignore-scripts'));
    assert.ok(argv.includes('--workspaces=false'));
    assert.ok(argv.includes('--package-lock=true'));
    writePluginPackage(options!.cwd!, name, provider, version);
    return { stdout: '', stderr: '', exitCode: 0 };
  });
}

function writePluginPackage(project: string, name: string, provider: string, version: string) {
  const directory = path.join(project, 'node_modules', name);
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

const ROUTER_VENDORS = {
  '@agent-device/adc': 'adc',
  '@agent-device/limrun': 'limrun',
  '@agent-device/revyl': 'revyl',
  '@run-cloud/agent-device': 'runcloud',
};

/** Stands in for `npm install @agent-device/router`: the router and its vendor plugins, hoisted. */
function installRouterFixture(
  version: string,
  overrides: {
    name?: string;
    dependencies?: Record<string, string>;
    vendorVersion?: string;
  } = {},
) {
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, options) => {
    const vendors = deviceRouterVendorVersions(version);
    const dependencies = overrides.dependencies ?? vendors;
    const manifest = { name: overrides.name ?? '@agent-device/router', version, dependencies };
    const project = options!.cwd!;
    const directory = path.join(project, 'node_modules', '@agent-device/router');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
    for (const [name, provider] of Object.entries(ROUTER_VENDORS))
      writePluginPackage(project, name, provider, overrides.vendorVersion ?? vendors[name]!);
    return { stdout: '', stderr: '', exitCode: 0 };
  });
}

const ROUTER_VENDOR_RANGES = deviceRouterVendorVersions('0.22.1');

function writeSelections(home: string, plugins: Record<string, unknown>) {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ plugins }));
}

test('add, pinned update and remove preserve flags, options and old installations', async () => {
  const { home, env } = pluginHome();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ platform: 'android' }));
  installFixture();
  await changePlugin('add', `${packageName}@1.2.3`, env);
  const [first] = installedPlugins(env);
  const config = readPluginConfig(env);
  config.plugins![packageName]!.options = { region: 'eu' };
  config.plugins![packageName]!.installation = '../damaged';
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  await changePlugin('update', packageName, env);
  const [second] = installedPlugins(env);
  assert.notEqual(first!.directory, second!.directory);
  assert.deepEqual(second!.selection.options, { region: 'eu' });
  const project = path.resolve(second!.directory, '../../..');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).dependencies,
    { [packageName]: '1.2.3' },
  );
  assert.equal(readPluginConfig(env).platform, 'android');
  await changePlugin('remove', packageName, env);
  assert.deepEqual(installedPlugins(env), []);
  assert.ok(fs.existsSync(first!.directory));
  assert.ok(fs.existsSync(second!.directory));
});

test.each([
  ['@agent-device/limrun', '0.22.1'],
  ['@agent-device/maestro', '0.22.0-nightly-0-22.20261118.187'],
  ['@agent-device/replay', '0.22.0-nightly.20261118.186'],
  ['@agent-device/web', '0.22.1'],
])('bare add stages %s at the running core version %s', async (name, version) => {
  const { env } = pluginHome();
  installFixture(name, 'example', version);
  await changePlugin('add', name, env, version);
  const [installed] = installedPlugins(env);
  const project = path.resolve(installed!.directory, '../../..');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).dependencies,
    { [name]: version },
  );
  assert.equal(readPluginConfig(env).plugins[name].version, undefined);
});

test('matching installs follow a CLI upgrade while explicit versions remain pinned', async () => {
  const { env } = pluginHome();
  const name = '@agent-device/limrun';
  installFixture(name, 'limrun', '0.22.1');
  await changePlugin('add', name, env, '0.22.1');
  installFixture(name, 'limrun', '0.22.2');
  await changePlugin('update', name, env, '0.22.2');
  assert.equal((await listPlugins(env, []))[0]?.version, '0.22.2');

  installFixture(name, 'limrun', '0.22.1');
  await changePlugin('add', `${name}@0.22.1`, env, '0.22.2');
  await changePlugin('update', name, env, '0.22.2');
  assert.equal((await listPlugins(env, []))[0]?.version, '0.22.1');
});

test('adding the router selects the missing vendors and keeps a pinned one as it is', async () => {
  const { home, env } = pluginHome();
  installFixture('@agent-device/limrun', 'limrun', '0.22.0');
  await changePlugin('add', '@agent-device/limrun@0.22.0', env, '0.22.1');
  const config = readPluginConfig(env);
  config.plugins['@agent-device/limrun'].options = { region: 'eu' };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const pinned = config.plugins['@agent-device/limrun'];

  installRouterFixture('0.22.1');
  await changePlugin('add', '@agent-device/router', env, '0.22.1');

  const plugins = readPluginConfig(env).plugins;
  assert.deepEqual(plugins['@agent-device/limrun'], pinned);
  const { installation } = plugins['@agent-device/adc'];
  // A bare router records no selector, so the core-release sync moves its vendors.
  assert.deepEqual(plugins['@agent-device/adc'], { installation, router: {} });
  assert.deepEqual(plugins['@agent-device/revyl'], { installation, router: {} });
  const argv = vi.mocked(runCmd).mock.calls.at(-1)?.[1] ?? [];
  assert.ok(argv.includes('--install-strategy=hoisted'));
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(home, 'plugins', installation, 'package.json'), 'utf8'))
      .dependencies,
    { '@agent-device/router': '0.22.1' },
  );
  assert.deepEqual(
    (await listPlugins(env, [])).map(({ name, version }) => ({ name, version })),
    [
      { name: '@agent-device/adc', version: '0.22.1' },
      { name: '@agent-device/limrun', version: '0.22.0' },
      { name: '@agent-device/revyl', version: '0.22.1' },
      { name: '@run-cloud/agent-device', version: '0.2.0-next.4' },
    ],
  );
});

test.each([
  ['0.22.4', '0.2.0-next.4', '0.2.0-next.5'],
  ['0.22.5-nightly.20261213.449', '0.2.0-next.4', '0.2.0-next.5'],
  ['0.22.5-nightly.20261216.478', '0.2.0-next.4', '0.2.0-next.5'],
  ['0.22.5', '0.2.0-next.5', '0.2.0-next.4'],
])(
  'router %s installs missing vendors only with its exact run.cloud pin',
  async (version, pin, wrong) => {
    const { env } = pluginHome();
    const dependencies = {
      '@agent-device/adc': version,
      '@agent-device/limrun': version,
      '@agent-device/revyl': version,
      '@run-cloud/agent-device': pin,
    };
    const install = () => changePlugin('add', `@agent-device/router@${version}`, env, '0.22.5');
    installRouterFixture(version, {
      dependencies: { ...dependencies, '@run-cloud/agent-device': wrong },
    });
    await assert.rejects(install(), {
      details: { reason: 'invalid_plugin', package: '@agent-device/router' },
    });
    installRouterFixture(version, { dependencies });
    await install();
    const installed = await listPlugins(env, []);
    assert.equal(installed.find(({ name }) => name === '@run-cloud/agent-device')?.version, pin);
  },
);

test('adding the router keeps a vendor installed from a local archive', async () => {
  const { home, env } = pluginHome();
  const archive = {
    installation: crypto.randomUUID(),
    artifact: { integrity: `sha512-${'A'.repeat(86)}==`, version: '0.22.0' },
  };
  writeSelections(home, { '@agent-device/limrun': archive });
  installRouterFixture('0.22.1');
  await changePlugin('add', '@agent-device/router', env, '0.22.1');
  const plugins = readPluginConfig(env).plugins;
  assert.deepEqual(plugins['@agent-device/limrun'], archive);
  assert.deepEqual(Object.keys(plugins).sort(), Object.keys(ROUTER_VENDORS));
});

test('an archived router with every vendor selected refuses add and update, and ensure keeps it', async () => {
  const { home, env } = pluginHome();
  const router = '@agent-device/router';
  const selected = { installation: crypto.randomUUID() };
  const archive = {
    ...selected,
    artifact: { integrity: `sha512-${'A'.repeat(86)}==`, version: '0.22.0' },
  };
  const vendors = Object.fromEntries(Object.keys(ROUTER_VENDORS).map((name) => [name, selected]));
  const selections = { ...vendors, [router]: archive };
  writeSelections(home, selections);
  for (const action of ['add', 'update'] as const)
    await assert.rejects(changePlugin(action, router, env, '0.22.1'), {
      details: { reason: 'artifact_update_requires_remove' },
    });
  await changePlugin('ensure', router, env, '0.22.1');
  assert.deepEqual(readPluginConfig(env).plugins, selections);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test('ensuring a plugin that another process selected keeps its version and stages nothing', async () => {
  const { home, env } = pluginHome();
  selectPlugin(home, 'example', pluginSource('example'));
  const before = readPluginConfig(env);
  await changePlugin('ensure', 'example@2.0.0', env);
  assert.deepEqual(readPluginConfig(env), before);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test('adding the router with every vendor selected stages nothing', async () => {
  const { home, env } = pluginHome();
  const selections = Object.fromEntries(
    Object.keys(ROUTER_VENDORS).map((name) => [name, { installation: crypto.randomUUID() }]),
  );
  writeSelections(home, selections);
  await changePlugin('add', '@agent-device/router', env, '0.22.1');
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
  assert.deepEqual(readPluginConfig(env).plugins, selections);
});

test.each([
  [
    'an extra dependency',
    { dependencies: { ...ROUTER_VENDOR_RANGES, '@agent-device/web': '0.22.1' } },
  ],
  ['no dependencies', { dependencies: {} }],
  ['a missing vendor', { dependencies: { '@agent-device/adc': '0.22.1' } }],
  [
    'a range instead of its release',
    { dependencies: { ...ROUTER_VENDOR_RANGES, '@agent-device/adc': '^0.22.1' } },
  ],
  ['another package name', { name: '@agent-device/other' }],
])('a router package with %s selects nothing', async (_case, overrides) => {
  const { env } = pluginHome();
  installRouterFixture('0.22.1', overrides);
  await assert.rejects(changePlugin('add', '@agent-device/router', env, '0.22.1'), {
    details: { reason: 'invalid_plugin', package: '@agent-device/router' },
  });
  assert.deepEqual(readPluginConfig(env), {});
});

test('a router whose installed vendor is another release selects nothing', async () => {
  const { env } = pluginHome();
  installRouterFixture('0.22.1', { vendorVersion: '0.22.0' });
  await assert.rejects(changePlugin('add', '@agent-device/router', env, '0.22.1'), {
    details: { reason: 'invalid_plugin', package: '@agent-device/router' },
  });
  assert.deepEqual(readPluginConfig(env), {});
});

test('a missing release the user chose gets registry guidance, not an agent-device update', async () => {
  const { env } = pluginHome();
  vi.mocked(runCmd).mockRejectedValue(
    new AppError('COMMAND_FAILED', 'npm failed', {
      stdout: JSON.stringify({
        error: { code: 'ETARGET', summary: `No matching version found for ${packageName}@9.9.9.` },
      }),
    }),
  );
  await assert.rejects(changePlugin('add', `${packageName}@9.9.9`, env, '0.22.1'), {
    message: `Could not install ${packageName}@9.9.9.`,
    details: {
      reason: 'plugin_version_resolution_failed',
      npmCode: 'ETARGET',
      package: packageName,
      version: '9.9.9',
      hint: 'Check whether this release and its dependencies are available in your npm registry. Use an explicit selector to choose another release.',
    },
  });
});

test('a failed install reports the npm error code and never its output', async () => {
  const { env } = pluginHome();
  const leak = 'https://user:secret@registry.example/@example/provider';
  vi.mocked(runCmd).mockRejectedValue(
    new AppError('COMMAND_FAILED', `npm failed: ${leak}`, {
      stdout: JSON.stringify({ error: { code: 'E404', summary: `404 Not Found - GET ${leak}` } }),
      stderr: `npm error 404 ${leak}`,
    }),
  );
  const failure = await changePlugin('add', `${packageName}@1.2.3`, env).catch(
    (error: unknown) => error,
  );
  assert.ok(failure instanceof AppError);
  assert.equal(failure.message, `Could not install ${packageName}@1.2.3.`);
  assert.equal(failure.details?.npmCode, 'E404');
  assert.equal(failure.details?.reason, 'plugin_version_resolution_failed');
  assert.ok(!JSON.stringify(failure.details).includes('registry.example'));
  assert.equal(failure.cause, undefined);
});

test.each(['0.22.0-dev', '0.0.0'])(
  'bare first-party add refuses core version %s before npm',
  async (version) => {
    const { env } = pluginHome();
    await assert.rejects(
      changePlugin('add', '@agent-device/limrun', env, version),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'plugin_version_unresolved');
        return true;
      },
    );
    assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
  },
);

test.each(['stdout', 'stderr'])(
  'a registry target failure on %s names the required version and preserves selection',
  async (stream) => {
    const { env } = pluginHome();
    const name = '@agent-device/limrun';
    installFixture(name, 'limrun', '0.22.1');
    await changePlugin('add', name, env, '0.22.1');
    const before = readPluginConfig(env);
    vi.mocked(runCmd).mockRejectedValue(
      new AppError('COMMAND_FAILED', 'npm install failed', {
        [stream]: '{"error":{"code":"ETARGET"}}',
      }),
    );
    await assert.rejects(changePlugin('update', name, env, '0.22.2'), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'plugin_version_resolution_failed');
      assert.equal(error.details?.package, name);
      assert.equal(error.details?.version, '0.22.2');
      return true;
    });
    assert.deepEqual(readPluginConfig(env), before);
  },
);

test('a matching release missing from npm tells the user to update agent-device on its channel', async () => {
  const { env } = pluginHome();
  vi.mocked(runCmd).mockRejectedValue(
    new AppError('COMMAND_FAILED', 'npm install failed', {
      stdout: JSON.stringify({
        error: {
          code: 'ETARGET',
          summary:
            'No matching version found for @agent-device/adc@0.22.0-nightly-0-22.20261203.370.',
        },
      }),
    }),
  );
  const coreVersion = '0.22.0-nightly-0-22.20261203.370';
  await assert.rejects(
    changePlugin('add', '@agent-device/adc', env, coreVersion),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(
        error.message,
        `@agent-device/adc@${coreVersion}, the release that matches this agent-device, is not published.`,
      );
      assert.equal(error.details?.reason, 'plugin_version_resolution_failed');
      assert.match(String(error.details?.hint), /npm install -g agent-device@nightly-0\.22/);
      assert.match(
        String(error.details?.hint),
        /agent-device plugins add @agent-device\/adc again/,
      );
      return true;
    },
  );
  assert.deepEqual(readPluginConfig(env), {});
});

test('a missing dependency release keeps the registry guidance, not the agent-device update', async () => {
  const { env } = pluginHome();
  const coreVersion = '0.22.0-nightly-0-22.20261203.384';
  vi.mocked(runCmd).mockRejectedValue(
    new AppError('COMMAND_FAILED', 'npm install failed', {
      stdout: JSON.stringify({
        error: { code: 'ETARGET', summary: 'No matching version found for ws@^99.0.0.' },
      }),
    }),
  );
  await assert.rejects(
    changePlugin('add', '@agent-device/adc', env, coreVersion),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.match(error.message, /^Could not install @agent-device\/adc@/);
      assert.equal(error.details?.reason, 'plugin_version_resolution_failed');
      assert.match(String(error.details?.hint), /its dependencies are available/);
      assert.doesNotMatch(String(error.details?.hint), /npm install -g agent-device/);
      return true;
    },
  );
});

test('a resolved package without a plugin entry names the version npm resolved', async () => {
  const { env } = pluginHome();
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, options) => {
    const directory = path.join(options!.cwd!, 'node_modules', packageName);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: packageName, version: '0.0.0' }),
    );
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  await assert.rejects(changePlugin('add', `${packageName}@latest`, env), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(
      error.message,
      `${packageName}@0.0.0 was resolved: Package does not export a provider plugin`,
    );
    assert.equal(error.details?.version, '0.0.0');
    return true;
  });
});

test('failed npm install and incompatible replacement preserve the active selection', async () => {
  const { home, env } = pluginHome();
  installFixture();
  await changePlugin('add', packageName, env);
  const before = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
  vi.mocked(runCmd).mockRejectedValue(new Error('npm failed'));
  await assert.rejects(changePlugin('update', packageName, env), {
    message: `Could not install ${packageName}.`,
  });
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), before);
  // The replacement exports neither ./agent-device nor a root entry, so it is not a plugin package.
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, options) => {
    const directory = path.join(options!.cwd!, 'node_modules', packageName);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: packageName,
        version: '2.0.0',
        type: 'module',
        exports: { './tools': './tools.js' },
      }),
    );
    fs.writeFileSync(path.join(directory, 'tools.js'), 'export {};');
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  await assert.rejects(changePlugin('update', packageName, env), { code: 'INVALID_ARGS' });
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), before);
  assert.equal(fs.readdirSync(path.join(home, 'plugins')).length, 1);
});

test('a factory shaped for the removed v1 contract still installs but never loads', async () => {
  const { env } = pluginHome();
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, options) => {
    const directory = path.join(options!.cwd!, 'node_modules', packageName);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: packageName,
        version: '1.2.3',
        type: 'module',
        engines: { node: '>=22.12' },
        'agent-device': { apiVersion: 3, provider: 'example' },
        exports: { './agent-device': { import: './plugin.mjs' } },
      }),
    );
    fs.writeFileSync(path.join(directory, 'plugin.mjs'), 'export default () => ({ register: 1 });');
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  // Installation only needs a loadable default export; the registry rejects the shape later.
  await changePlugin('add', packageName, env);
  const [listed] = await listPlugins(env, []);
  assert.deepEqual(
    { name: listed?.name, compatible: listed?.compatible, reason: listed?.error?.reason },
    { name: packageName, compatible: false, reason: 'incompatible-plugin-api' },
  );
});

test('concurrent additions serialize without dropping the other package', async () => {
  const { env } = pluginHome();
  vi.mocked(runCmd).mockImplementation(async (_, __, options) => {
    const { dependencies } = JSON.parse(
      fs.readFileSync(path.join(options!.cwd!, 'package.json'), 'utf8'),
    );
    const name: string = Object.keys(dependencies)[0]!;
    const directory = path.join(options!.cwd!, 'node_modules', name);
    fs.mkdirSync(directory, { recursive: true });
    const provider = name.toLowerCase().replaceAll(/[^a-z0-9-]/g, '-');
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name,
        version: '1.2.3',
        type: 'module',
        engines: { node: '>=22.12' },
        'agent-device': { apiVersion: 3, provider },
        exports: { './agent-device': { import: './plugin.mjs' } },
      }),
    );
    fs.writeFileSync(path.join(directory, 'plugin.mjs'), pluginSource(provider));
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  await Promise.all([changePlugin('add', 'constructor', env), changePlugin('add', 'two', env)]);
  assert.deepEqual(
    installedPlugins(env)
      .map(({ name }) => name)
      .sort(),
    ['constructor', 'two'],
  );
});

test('invalid package sources and damaged selections fail before invoking npm', async () => {
  const { home, env } = pluginHome();
  for (const name of [
    '--registry=evil',
    '../plugin',
    'plugin@file:../plugin',
    'plugin@npm:other',
    'https://example.com/plugin',
  ]) {
    await assert.rejects(changePlugin('add', name, env), { code: 'INVALID_ARGS' });
  }
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ plugins: { one: { installation: '../other' } } }),
  );
  assert.equal((await listPlugins(env, []))[0]?.compatible, false);
  await changePlugin('remove', 'one', env);
  assert.deepEqual(await listPlugins(env, []), []);
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ plugins: { UPPERCASE: null } }),
  );
  await changePlugin('remove', 'UPPERCASE', env);
  assert.deepEqual(await listPlugins(env, []), []);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test('a duplicate provider id is settled by the registry when the store composes', async () => {
  const { home, env } = pluginHome();
  selectPlugin(home, 'first', pluginSource('example'));
  selectPlugin(home, 'second', pluginSource('example'));
  const listed = await listPlugins(env, []);
  assert.deepEqual(
    listed.map(({ name, compatible, error }) => [name, compatible, error?.reason]),
    [
      ['first', true, undefined],
      ['second', false, 'duplicate_provider'],
    ],
  );
  // A dormant built-in claims the id first, so a store package cannot take it either.
  const { home: otherHome, env: otherEnv } = pluginHome();
  selectPlugin(otherHome, 'limrun-plugin', pluginSource('limrun'));
  const limrun = await listPlugins(otherEnv, ['limrun']);
  assert.deepEqual(
    limrun.map(({ name, compatible, error }) => [name, compatible, error?.reason]),
    [['limrun-plugin', false, 'duplicate_provider']],
  );
});

test('broken siblings do not block pinned updates or unrelated additions', async () => {
  for (const damage of ['missing', 'json', 'load']) {
    const { home, env } = pluginHome();
    installFixture();
    await changePlugin('add', `${packageName}@1.2.3`, env);
    selectPlugin(home, 'broken', 'throw new Error("must not evaluate");');
    const config = readPluginConfig(env);
    config.plugins![packageName]!.options = { region: 'eu' };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
    const directory = path.join(home, 'plugins', config.plugins!.broken!.installation);
    if (damage === 'missing') fs.rmSync(directory, { recursive: true });
    if (damage === 'json')
      fs.writeFileSync(path.join(directory, 'node_modules/broken/package.json'), '{');
    await changePlugin('update', packageName, env);
    const repaired = readPluginConfig(env).plugins![packageName]!;
    assert.deepEqual(repaired.options, { region: 'eu' });
    assert.equal(repaired.version, '1.2.3');
    assert.deepEqual(readPluginConfig(env).plugins!.broken, config.plugins!.broken);
    installFixture('other', 'other');
    await changePlugin('add', 'other', env);
    const listed = await listPlugins(env, []);
    assert.deepEqual(
      listed.map(({ name, compatible }) => [name, compatible]),
      [
        ['@example/provider', true],
        ['broken', false],
        ['other', true],
      ],
    );
  }
});

test('a fixed daemon detects replacement of a selected replay installation without importing it', async () => {
  const { home, env } = pluginHome();
  const name = '@agent-device/replay';
  selectPlugin(home, name, 'throw new Error("selection checks must not import this package");');
  const guard = createPluginSelectionGuard(await storePluginCandidates(env), env);
  assert.doesNotThrow(() => guard(name));
  selectPlugin(home, '@example/unrelated', 'throw new Error("unrelated");');
  assert.doesNotThrow(() => guard(name));
  selectPlugin(home, name, 'throw new Error("replacement, same npm version");');
  assert.throws(
    () => guard(name),
    (error: unknown) => {
      assert.equal(
        (error as { details?: { reason?: string } }).details?.reason,
        'daemon-plugin-set-stale',
      );
      return true;
    },
  );
});

test('a null replay selection is invalid configuration rather than an absent package', () => {
  const { home, env } = pluginHome();
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ plugins: { '@agent-device/replay': null } }),
  );
  const guard = createPluginSelectionGuard([], env);
  assert.throws(
    () => guard('@agent-device/replay'),
    (error: unknown) => {
      assert.equal((error as { details?: { reason?: string } }).details?.reason, 'invalid_plugin');
      return true;
    },
  );
});

test('equivalent nested option key order keeps the daemon selection current', async () => {
  const { home, env } = pluginHome();
  const name = '@agent-device/replay';
  selectPlugin(home, name, 'throw new Error("must not import");');
  const config = readPluginConfig(env);
  const selection = config.plugins[name];
  selection.options = { region: 'eu', nested: { retries: 2, labels: ['a', 'b'] } };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const guard = createPluginSelectionGuard(await storePluginCandidates(env), env);
  config.plugins[name] = {
    options: { nested: { labels: ['a', 'b'], retries: 2 }, region: 'eu' },
    installation: selection.installation,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  assert.doesNotThrow(() => guard(name));
  config.plugins[name].options.nested.labels.reverse();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  assert.throws(
    () => guard(name),
    (error: unknown) => {
      assert.equal(
        (error as { details?: { reason?: string } }).details?.reason,
        'daemon-plugin-set-stale',
      );
      return true;
    },
  );
});

test.each([
  ['1.2.3-01', false],
  ['1.2.3-rc.01', false],
  ['1.2.3-00', false],
  ['1.2.3-0', true],
  ['1.2.3-01a', true],
  ['1.2.3-1a.0+001', true],
  ['1.2.3+01', true],
] as const)('artifact selection validates exact SemVer %s', async (version, valid) => {
  const { home, env } = pluginHome();
  selectPlugin(home, 'example', pluginSource('example'), { manifest: { version } });
  const config = readPluginConfig(env);
  config.plugins.example.artifact = {
    version,
    integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const [entry] = await listPlugins(env, []);
  assert.equal(entry?.compatible, valid);
  if (valid) assert.equal(entry?.version, version);
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test('registry staging cleanup failure reports both errors and releases the store lock', async () => {
  const { home, env } = pluginHome();
  const plugins = path.join(fs.realpathSync(home), 'plugins');
  const installError = new AppError('INVALID_ARGS', 'registry install failed');
  const cleanupError = new Error('registry cleanup failed');
  vi.mocked(runCmd).mockRejectedValue(installError);
  const rm = fs.rmSync.bind(fs);
  const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (typeof target === 'string' && path.dirname(target) === plugins) throw cleanupError;
    return rm(target, options);
  });
  let failure: unknown;
  try {
    await changePlugin('add', packageName, env);
  } catch (error) {
    failure = error;
  } finally {
    spy.mockRestore();
  }
  const attempt = tryAcquireProcessLock({
    lockDirPath: path.join(fs.realpathSync(home), 'plugins.lock'),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  if (attempt.status === 'acquired') await attempt.acquisition.release();
  assert.equal(attempt.status, 'acquired');
  assert.ok(failure instanceof AppError);
  assert.equal(failure.code, 'COMMAND_FAILED');
  assert.ok(failure.details);
  assert.equal(failure.details.reason, 'plugin_cleanup_failed');
  assert.equal(
    (failure.details.installationError as { message: string }).message,
    `Could not install ${packageName}.`,
  );
  assert.equal((failure.details.cleanupError as { message: string }).message, cleanupError.message);
  assert.equal((failure.cause as AppError).code, installError.code);
});

test('removal does not create or remove a staging project', async () => {
  const { home, env } = pluginHome();
  selectPlugin(home, 'example', pluginSource('example'));
  const before = fs.readdirSync(path.join(home, 'plugins'));
  const spy = vi.spyOn(fs, 'rmSync');
  try {
    await changePlugin('remove', 'example', env);
    assert.deepEqual(fs.readdirSync(path.join(home, 'plugins')), before);
    assert.equal(
      spy.mock.calls.filter(
        ([target]) =>
          typeof target === 'string' &&
          path.dirname(target) === path.join(fs.realpathSync(home), 'plugins'),
      ).length,
      0,
    );
    assert.deepEqual(readPluginConfig(env).plugins, {});
  } finally {
    spy.mockRestore();
  }
});

test('a release failure after publication preserves the selected installation', async () => {
  const { home, env } = pluginHome();
  installFixture();
  const lock = path.join(fs.realpathSync(home), 'plugins.lock');
  const rmdir = fs.rmdirSync.bind(fs);
  const spy = vi.spyOn(fs, 'rmdirSync').mockImplementation((target, options) => {
    if (target === lock) throw new Error('release failed');
    return rmdir(target, options);
  });
  try {
    await assert.rejects(
      changePlugin('add', packageName, env),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'COMMAND_FAILED' &&
        error.details?.ownerReleaseUnverified === true,
    );
    const [selected] = installedPlugins(env);
    assert.ok(selected);
    assert.ok(fs.existsSync(path.join(selected.directory, 'package.json')));
  } finally {
    spy.mockRestore();
  }
});

test('installInProject on windows runs npm-cli.js under node or falls back to npm.exe on PATH', async () => {
  const { home, env } = pluginHome();
  const nodeDir = path.join(home, 'nodejs');
  const fakeNode = path.join(nodeDir, 'node.exe');
  const bundledNpmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const advertisedNpmCli = path.join(home, 'advertised', 'npm-cli.js');
  const nativeBinDir = path.join(home, 'native-bin');
  const nativeNpmExe = path.join(nativeBinDir, 'npm.exe');
  fs.mkdirSync(path.dirname(bundledNpmCli), { recursive: true });
  fs.writeFileSync(bundledNpmCli, '');
  fs.mkdirSync(path.dirname(advertisedNpmCli), { recursive: true });
  fs.writeFileSync(advertisedNpmCli, '');
  fs.mkdirSync(nativeBinDir, { recursive: true });
  fs.writeFileSync(nativeNpmExe, '');
  fs.chmodSync(nativeNpmExe, 0o755);

  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const origExecPath = Object.getOwnPropertyDescriptor(process, 'execPath');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Object.defineProperty(process, 'execPath', { value: fakeNode, configurable: true });

  try {
    vi.mocked(runCmd).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

    // 1. Advertised npm_execpath pointing to npm-cli.js
    await installInProject(home, { npm_execpath: advertisedNpmCli });
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[0], fakeNode);
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[1]?.[0], advertisedNpmCli);
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[1]?.[1], 'install');

    // 2. Fallback to bundled npm-cli.js beside node when npm_execpath is absent or not npm-cli.js
    vi.mocked(runCmd).mockClear();
    await installInProject(home, { npm_execpath: path.join(home, 'pnpm.cjs') });
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[0], fakeNode);
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[1]?.[0], bundledNpmCli);
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[1]?.[1], 'install');

    // 3. Fallback to native npm.exe on PATH when neither npm-cli.js exists
    vi.mocked(runCmd).mockClear();
    fs.rmSync(bundledNpmCli);
    await installInProject(home, { PATH: nativeBinDir });
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[0], nativeNpmExe);
    assert.equal(vi.mocked(runCmd).mock.calls[0]?.[1]?.[0], 'install');

    // 4. Missing npm-cli.js and npm.exe fails with TOOL_MISSING and specific hint without spawning
    vi.mocked(runCmd).mockClear();
    await assert.rejects(
      installInProject(home, { PATH: '' }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'TOOL_MISSING' &&
        error.message === 'npm not found in PATH' &&
        typeof error.details?.hint === 'string' &&
        error.details.hint.includes('npm-cli.js') &&
        error.details.hint.includes('npm_execpath'),
    );
    assert.equal(vi.mocked(runCmd).mock.calls.length, 0);

    // 5. Registry install preserves the specific TOOL_MISSING hint through installFailure
    await assert.rejects(
      changePlugin('add', packageName, { ...env, PATH: '', npm_execpath: '' }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'TOOL_MISSING' &&
        typeof error.details?.hint === 'string' &&
        error.details.hint.includes('npm-cli.js') &&
        error.details.hint.includes('npm_execpath'),
    );
  } finally {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    if (origExecPath) Object.defineProperty(process, 'execPath', origExecPath);
  }
});
