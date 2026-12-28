import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { mkdtempForTest } from '@agent-device/test-kit';
import { afterEach, expect, test, vi } from 'vitest';
import type { MachineBuildRequest } from 'agent-device/plugins';
import { MARK_START, PACK_APP } from './build-on-machine.ts';
import { limrunPlugin } from './plugin.ts';

const sdk = vi.hoisted(() => ({
  createClient: vi.fn(),
  org: vi.fn(),
  sync: vi.fn(),
  xcodebuild: vi.fn(),
  run: vi.fn(),
  download: vi.fn(),
}));
vi.mock('./download-file.ts', () => ({ downloadLimrunFile: sdk.download }));
vi.mock('@limrun/api', () => ({
  default: class {
    xcodeInstances = { createClient: sdk.createClient, create: sdk.org, delete: sdk.org };
    assets = { getOrCreate: sdk.org };
  },
}));
afterEach(() => vi.resetAllMocks());

const machine = { apiUrl: 'https://machine.example', token: 'machine-secret' };
const expo = '{"dependencies":{"expo":"58","react-native":"0.89"}}';
const native = '{"dependencies":{"react-native":"0.89.1"}}';
const settings = (...names: string[]) =>
  names
    .map((name) => `\t\tA = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tname = ${name};\n`)
    .join('');

async function staged(files: Record<string, string>, options: Partial<MachineBuildRequest> = {}) {
  const sourceDir = await mkdtempForTest('build-machine-');
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(sourceDir, name)), { recursive: true });
    await fs.writeFile(path.join(sourceDir, name), text);
  }
  const stream = { on: vi.fn() };
  const done = { stdout: stream, stderr: stream, exitCode: 0, status: 'SUCCEEDED' };
  sdk.xcodebuild.mockReturnValue(done);
  sdk.run.mockResolvedValue({ exitCode: 0 });
  sdk.createClient.mockResolvedValue(sdk);
  const log = vi.fn();
  const context = { signal: new AbortController().signal, stage: vi.fn(), log };
  const request = {
    buildId: 'b',
    sourceDir,
    projectDir: '.',
    platform: 'ios' as const,
    outDir: '/out',
  };
  const prepare = () =>
    limrunPlugin().contributes[0]!.build!.prepareOnMachine!({ ...request, ...options });
  const run = async (variables?: Record<string, string>) =>
    await (
      await prepare()
    )(machine, { ...context, variables });
  return { log, prepare, stream, run };
}

const project = 'ios/Demo.xcodeproj/project.pbxproj';
const scheme = 'ios/Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme';
const bare = { 'package.json': native, [project]: settings('Debug', 'Release'), 'ios/Podfile': '' };

test.each<[string, Record<string, string>, Partial<MachineBuildRequest>, object]>([
  ['Expo', { 'package.json': expo }, {}, { configuration: 'Release' }],
  [
    'bare React Native',
    { ...bare, [scheme]: '' },
    {},
    { workspace: 'ios/Demo.xcworkspace', scheme: 'Demo', configuration: 'Release' },
  ],
  [
    'debug React Native',
    bare,
    { configuration: 'debug' as const, target: 'Other' },
    { workspace: 'ios/Demo.xcworkspace', scheme: 'Other', configuration: 'Debug' },
  ],
  [
    'native',
    { 'Demo.xcodeproj/project.pbxproj': settings('Debug') },
    {},
    { project: 'Demo.xcodeproj', configuration: 'Debug' },
  ],
])(
  'builds %s with an explicit configuration and no account call',
  async (_, files, options, want) => {
    const { run, log } = await staged(files, options);
    await expect(run()).resolves.toEqual({ artifactPath: '/out/app.tar.gz' });
    expect(sdk.createClient).toHaveBeenCalledWith({ ...machine, logLevel: 'none' });
    expect(sdk.xcodebuild).toHaveBeenCalledWith({ ...want, sdk: 'iphonesimulator' }, undefined);
    expect(sdk.run.mock.calls.map(([command]) => command)).toEqual([MARK_START, PACK_APP]);
    const [marked, packed] = sdk.run.mock.invocationCallOrder;
    const [compiled] = sdk.xcodebuild.mock.invocationCallOrder;
    expect(sdk.sync.mock.invocationCallOrder[0]).toBeLessThan(marked!);
    expect(marked).toBeLessThan(compiled!);
    expect(compiled).toBeLessThan(packed!);
    expect(sdk.download).toHaveBeenCalledWith({
      url: 'https://machine.example/files?path=.agent-device-app.tar.gz',
      instance: machine,
      destinationPath: '/out/app.tar.gz',
      timeoutMs: 600_000,
      signal: expect.any(AbortSignal),
    });
    expect(sdk.org).not.toHaveBeenCalled();
    const metro = log.mock.calls.flat().filter((line: string) => line.includes('Metro'));
    expect(metro).toHaveLength(options.configuration === 'debug' ? 1 : 0);
  },
);

const rn = (more: object = {}) =>
  JSON.stringify({ dependencies: { expo: '58', 'react-native': '0.89' }, ...more });
const local = (version: string) => rn({ devDependencies: { shared: version } });
const rootLock = { 'package.json': '{}', 'package-lock.json': '' };
const nested = { ...rootLock, 'app/package.json': rn(), 'app/yarn.lock': '' };
const nestedBare = {
  ...rootLock,
  'app/yarn.lock': '',
  ...Object.fromEntries(Object.entries(bare).map(([name, text]) => ['app/' + name, text])),
};
const whole = { reactNative: { expoAppDir: 'app' } };
const workspace = 'ios/Demo.xcworkspace';

test.each<[string, Record<string, string>, string, string, object, object | undefined]>([
  ['an app with its own lockfile', nested, 'app', 'app', {}, undefined],
  ['a bare app with its own lockfile', nestedBare, 'app', 'app', { workspace }, undefined],
  ['a bare app from its ios folder', nestedBare, 'app/ios', 'app', { workspace }, undefined],
  [
    'a workspace below the Git root',
    {
      ...rootLock,
      'js/package.json': '{"workspaces":["apps/*"]}',
      'js/bun.lock': '',
      'js/apps/a/package.json': local('workspace:*'),
    },
    'js/apps/a',
    'js',
    {},
    { reactNative: { expoAppDir: 'apps/a' } },
  ],
  [
    'an app that the root workspaces do not list',
    { ...nested, 'package.json': '{"workspaces":["packages/*"]}' },
    'app',
    'app',
    {},
    undefined,
  ],
  [
    'an app with a local dependency inside its folder',
    { ...nested, 'app/package.json': local('file:./modules/x') },
    'app',
    'app',
    {},
    undefined,
  ],
  ...['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock'].map(
    (lock): [string, Record<string, string>, string, string, object, object] => [
      `a workspace with one ${lock}`,
      { 'package.json': '{"workspaces":["app"]}', [lock]: '', 'app/package.json': rn() },
      'app',
      '.',
      {},
      whole,
    ],
  ),
  ...['file:../x', 'link:../x', '../x', 'workspace:*'].map(
    (version): [string, Record<string, string>, string, string, object, object] => [
      `an app that depends on ${version}`,
      { ...nested, 'app/package.json': local(version) },
      'app',
      '.',
      {},
      whole,
    ],
  ),
  ...['["./a*/"]', '{"packages":["{app,web}"]}'].map(
    (list): [string, Record<string, string>, string, string, object, object] => [
      `an app that the root lists in ${list}`,
      { ...nested, 'package.json': `{"workspaces":${list}}` },
      'app',
      '.',
      {},
      whole,
    ],
  ),
  ['no lockfile', { 'package.json': '{}', 'app/package.json': rn() }, 'app', '.', {}, whole],
  ['an app at the Git root', { 'package.json': rn(), 'yarn.lock': '' }, '.', '.', {}, undefined],
  [
    'a native app without package.json',
    { ...rootLock, 'app/yarn.lock': '', 'app/Demo.xcodeproj/project.pbxproj': settings('Debug') },
    'app',
    '.',
    { project: 'app/Demo.xcodeproj' },
    undefined,
  ],
])('syncs the right folder for %s', async (_, files, projectDir, folder, want, options) => {
  const { run, log } = await staged(files, { projectDir });
  await run();
  const [synced] = sdk.sync.mock.calls[0]!;
  expect(sdk.xcodebuild).toHaveBeenCalledWith(expect.objectContaining(want), options);
  const root = path.join(synced, path.relative(folder, '.'));
  await expect(fs.access(path.join(root, Object.keys(files)[0]!))).resolves.toBeUndefined();
  expect(path.relative(root, synced) || '.').toBe(folder);
  const notes = log.mock.calls.flat().filter((line: string) => line.includes('--send-file'));
  expect(notes).toHaveLength(folder === '.' ? 0 : 1);
  if (folder !== '.') expect(notes[0]).toContain(JSON.stringify(folder));
});

test('sends the whole repository when a link leaves the app folder', async () => {
  const { prepare, run } = await staged(nested, { projectDir: 'app' });
  await prepare();
  await run();
  const [folder] = sdk.sync.mock.calls[0]!;
  await fs.symlink('../package.json', path.join(folder, 'shared.json'));
  await run();
  expect(sdk.sync.mock.calls[1]![0]).toBe(path.dirname(folder));
});

test('names files from the Git root when only the app folder is sent', async () => {
  const { run, stream } = await staged(nested, { projectDir: 'app' });
  stream.on.mockImplementation((_event: string, append: (text: string) => void) =>
    append('/Users/limrun/work/source/ios/A.swift:1: error: bad\n'),
  );
  sdk.xcodebuild.mockReturnValue({
    stdout: stream,
    stderr: stream,
    exitCode: 65,
    status: 'FAILED',
  });
  await expect(run()).rejects.toThrow('Xcode build failed. app/ios/A.swift:1: error: bad');
});

test.each([
  [
    'a custom configuration',
    { ...bare, [project]: settings('DebugDevelopment') },
    /DebugDevelopment/,
  ],
  [
    'several schemes',
    {
      ...bare,
      [scheme.replace(/Demo\.xcs/, 'A.xcs')]: '',
      [scheme.replace(/Demo\.xcs/, 'B.xcs')]: '',
    },
    /--scheme: A, B/,
  ],
  ['no app at the Git root', { 'apps/a/package.json': expo }, /folder of the app/],
])('refuses %s before a machine exists', async (_, files, message) => {
  const { prepare } = await staged(files);
  await expect(prepare()).rejects.toThrow(message);
  expect(sdk.createClient).not.toHaveBeenCalled();
});

test('refuses a folder outside the staged source', async () => {
  const { prepare } = await staged({ 'package.json': expo }, { projectDir: '../outside' });
  await expect(prepare()).rejects.toThrow(/inside the staged repository/);
});

test('redacts the machine token from compiler output and names a missing app', async () => {
  const { run, stream } = await staged({ 'package.json': expo });
  sdk.run.mockResolvedValueOnce({ exitCode: 0 }).mockResolvedValue({ exitCode: 3 });
  await expect(run()).rejects.toHaveProperty('details.reason', 'limrun_build_app_not_found');
  sdk.run.mockResolvedValue({ exitCode: 0 });
  stream.on.mockImplementation((_event: string, append: (text: string) => void) =>
    append('error: bad machine-secret\n'),
  );
  sdk.xcodebuild.mockReturnValue({
    stdout: stream,
    stderr: stream,
    exitCode: 65,
    status: 'FAILED',
  });
  await expect(run()).rejects.toThrow('Xcode build failed. error: bad [REDACTED]');
});

test('gives named variables only to the compile call', async () => {
  const { run } = await staged({ 'package.json': expo });
  await run({ TOKEN: 'variable-secret==', PEM: 'first-line\nsecond-line' });
  expect(sdk.xcodebuild.mock.calls[0]![1]).toEqual({
    env: ['TOKEN=variable-secret==', 'PEM=first-line\nsecond-line'],
  });
  const others = [sdk.createClient, sdk.sync, sdk.run, sdk.download].map((call) => call.mock.calls);
  expect(JSON.stringify(others)).not.toMatch(/variable-secret|-line/);
});

async function failedOutput(records: string[], variables?: Record<string, string>) {
  const { run, stream } = await staged({ 'package.json': expo });
  stream.on.mockImplementation((_event: string, append: (text: string) => void) =>
    records.forEach(append),
  );
  const stderr = { on: vi.fn() };
  sdk.xcodebuild.mockReturnValue({ stdout: stream, stderr, exitCode: 65, status: 'FAILED' });
  const failure: Error = await run(variables).catch((error) => error);
  return failure.message.replace('Xcode build failed. ', '');
}

const T = 'secret-value';
test.each<[string, Record<string, string>, string[], string]>([
  [
    'escaped',
    { T: 'secret-==' },
    [String.raw`export T\=`, String.raw`secret-\=\=`],
    String.raw`export T\=` + '\n[redacted]',
  ],
  ['split over records', { T }, ['bad secret-', 'val', 'ue end'], 'bad [redacted] end'],
  ['split at the flush', { T }, ['error: x\n', 'x'.repeat(8192), 'secret-', 'value'], 'error: x'],
  ['with a bare CR', { T: 'first-line\rab\nlast' }, ['ab\rlast\n'], '[redacted]\n[redacted]'],
  ['inside the machine token', { T: 'e-secret' }, ['bad machine-secret\n'], 'bad [redacted]'],
  ['of a few lines', { T: '{\nfirst-line\n}' }, ["{ can't first-line }\n"], "{ can't [redacted] }"],
  ['line of symbols', { T: 'release-user\n!@#$%^&*()_+' }, ['!@#$%^&*()_+\n'], '[redacted]'],
  ['after its own half', { T: 'k9P2wB7xk9P2wB7x' }, ['k9P2wB7x'.repeat(3) + '\n'], '[redacted]'],
  ['after its prefix', { A: 'secret-1', T: 'secret-1-more' }, ['secret-1-more\n'], '[redacted]'],
])('hides a value %s', async (_, variables, records, want) => {
  expect(await failedOutput(records, variables)).toBe(want);
  expect(await failedOutput(records.slice(-2), variables)).not.toMatch(/secret-|value|ab|last/);
});

test('without named variables, script errors and listings stay', async () => {
  const listing = String.raw`export T\=plain`;
  const error = 'export failed: error: missing signing identity';
  expect(await failedOutput([error + '\n'])).toBe(error);
  expect(await failedOutput([listing + '\n'])).toBe(listing);
  expect(await failedOutput(['bad machine-secret\n'])).toBe('bad [REDACTED]');
});

test('shows no output that is too long to hide the values in', async () => {
  const records = [...Array<string>(65).fill('x'.repeat(64 * 1024)), 'error: secret-value\n'];
  expect(await failedOutput(records, { T })).toMatch(/^Its output is too long to hide/);
  expect(await failedOutput(records)).toBe('error: secret-value');
});

test('packs only the simulator app that this build produced', async () => {
  const home = await mkdtempForTest('build-home-');
  const cwd = path.join(home, 'work', 'source');
  const products = path.join(home, 'Derived Data', 'Build', 'Products');
  const add = async (folder: string, name: string, root = products) => {
    await fs.mkdir(path.join(root, folder, name), { recursive: true });
    await fs.writeFile(path.join(root, folder, name, 'Info.plist'), name);
  };
  // Tracked fixtures arrive with the source, before the compile starts.
  const fixtures = path.join(cwd, 'Build', 'Products');
  await add('Release-iphonesimulator', 'My App.app', fixtures);
  await add('Release-iphonesimulator', 'Clip.app', fixtures);
  const shell = (command: string, env: NodeJS.ProcessEnv = {}) =>
    promisify(execFile)('/bin/sh', ['-c', command], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, ...env },
    });
  // Some filesystems keep change times in steps of a few milliseconds.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  await tick();
  await shell(MARK_START);
  await tick();
  await add('Release-iphonesimulator', 'My App.app');
  await add('Release-iphonesimulator', 'DemoUITests-Runner.app');
  await add('Debug-iphonesimulator', 'Old.app');
  const pack = (name: string) => shell(PACK_APP, { APP_NAME: name, APP_CONFIGURATION: 'Release' });
  // The scheme's fixture must not win over the one app that was built.
  await pack('Clip');
  const list = await promisify(execFile)('tar', ['-tzf', '.agent-device-app.tar.gz'], { cwd });
  expect(list.stdout).toContain('My App.app/Info.plist');
  expect(list.stdout).not.toMatch(/Runner|Old/);
  await add('Release-iphonesimulator', 'Clip.app');
  await expect(pack('')).rejects.toHaveProperty('code', 3);
  // A partial name match is not the app of the scheme, and two exact matches are ambiguous.
  await expect(pack('Cl')).rejects.toHaveProperty('code', 3);
  await pack('Clip');
  await add('Release-iphonesimulator', 'Clip.app', path.join(home, 'Other', 'Build', 'Products'));
  await expect(pack('Clip')).rejects.toHaveProperty('code', 3);
});
