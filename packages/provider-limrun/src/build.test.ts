import fs from 'node:fs/promises';
import path from 'node:path';
import { inspect } from 'node:util';
import { mkdtempForTest } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import { afterEach, expect, test, vi } from 'vitest';
import type { ClientOptions, Limrun } from '@limrun/api';
import type { BuildContext, BuildRequest } from 'agent-device/plugins';
import type { AppError } from '@agent-device/kernel/errors';
import { limrunPlugin } from './plugin.ts';

const sdk = vi.hoisted(() => ({
  connect: vi.fn(),
  fetch: vi.fn(),
  xcodeInstances: {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
    createClient: vi.fn(),
  },
  assets: { getOrCreate: vi.fn(), delete: vi.fn() },
  download: vi.fn(),
}));
vi.mock('@limrun/api', async (importOriginal) => {
  const { default: Client } = await importOriginal<typeof import('@limrun/api')>();
  return {
    default: class extends Client {
      constructor(options: ClientOptions) {
        super({ ...options, fetch: sdk.fetch });
        Object.assign(this, { xcodeInstances: sdk.xcodeInstances, assets: sdk.assets });
        sdk.connect(this);
      }
    },
  };
});
vi.mock('./download-file.ts', () => ({ downloadLimrunFile: sdk.download }));
afterEach(() => vi.resetAllMocks().unstubAllEnvs());

function setup() {
  vi.stubEnv('LIMRUN_CUSTOM_HEADERS', undefined);
  const request: BuildRequest = {
    buildId: 'unique',
    sourceDir: '/staged',
    projectDir: '.',
    platform: 'ios',
    target: 'Demo',
    configuration: 'debug',
    maxMinutes: 9,
    outDir: '/private',
  };
  const controller = new AbortController();
  const context = {
    env: { AGENT_DEVICE_BUILD_KEY: 'fixture' },
    signal: controller.signal,
    stage: vi.fn(),
    started: vi.fn(),
    ended: vi.fn(),
    log: vi.fn(),
  } satisfies BuildContext;
  const run = (options?: Partial<BuildRequest>) =>
    limrunPlugin().contributes[0]!.build!.run({ ...request, ...options }, context);
  const api = sdk.xcodeInstances;
  api.create.mockResolvedValue({
    metadata: { id: 'machine' },
    status: { state: 'ready', token: 'instance-value' },
  });
  api.delete.mockResolvedValue(undefined);
  api.list.mockResolvedValue({ items: [] });
  api.get.mockImplementation(async () => ({
    status: { state: api.delete.mock.calls.length ? 'terminated' : 'ready' },
  }));
  const sync = vi.fn().mockResolvedValue({});
  const stream = { on: vi.fn() };
  const done = { stdout: stream, stderr: stream, exitCode: 0, status: 'SUCCEEDED' };
  const xcodebuild = vi.fn().mockReturnValue(done);
  const install = vi.fn().mockReturnValue(done);
  const setXcode = vi.fn().mockResolvedValue({ bound: { version: '27.1' } });
  api.createClient.mockResolvedValue({ sync, xcodebuild, run: install, setXcode });
  sdk.assets.getOrCreate.mockResolvedValue({
    id: 'asset',
    signedUploadUrl: 'upload',
    signedDownloadUrl: 'download',
  });
  sdk.assets.delete.mockResolvedValue(undefined);
  return { api, run, context, controller, sync, install, xcodebuild, stream };
}

test('creates one cold, labelled, time-limited machine, syncs every staged path and deletes both resources', async () => {
  const { run, api, context, sync, xcodebuild } = setup();
  Object.assign(context, { variables: { TOKEN: 'variable-secret' } });
  const output = await run({ xcodeVersion: '27' });
  assert.equal(output.xcodeVersion, '27.1');
  const others = [Object.values(api), Object.values(sdk.assets), sync, sdk.connect, sdk.download];
  const callbacks = [context.stage, context.started, context.ended, context.log];
  for (const { mock } of [...others.flat(), ...callbacks])
    expect(inspect(mock.calls, { depth: 6 })).not.toContain('variable-secret');
  expect(sdk.connect).toHaveBeenCalledWith(
    expect.objectContaining({
      apiKey: 'fixture',
      baseURL: 'https://api.limrun.com',
      logLevel: 'off',
    }),
  );
  expect(api.create).toHaveBeenCalledWith(
    {
      wait: false,
      reuseIfExists: false,
      metadata: { labels: { buildId: 'unique' } },
      spec: { hardTimeout: '9m', role: { permissions: [] } },
    },
    { signal: context.signal, maxRetries: 0 },
  );
  assert.equal(output.artifactPath, path.join('/private', 'app.tar.gz'));
  expect(context.stage.mock.calls).toEqual([
    ['queued'],
    ['preparing'],
    ['uploading'],
    ['compiling'],
    [],
    ['downloading'],
    [],
  ]);
  const [, , , , compileEnd, downloadStart, downloadEnd] = context.stage.mock.invocationCallOrder;
  expect(compileEnd).toBeLessThan(api.delete.mock.invocationCallOrder[0]!);
  expect(downloadStart).toBeGreaterThan(context.ended.mock.invocationCallOrder[0]!);
  expect(downloadStart).toBeLessThan(sdk.download.mock.invocationCallOrder[0]!);
  expect(downloadEnd).toBeGreaterThan(sdk.download.mock.invocationCallOrder[0]!);
  expect(downloadEnd).toBeLessThan(sdk.assets.delete.mock.invocationCallOrder[0]!);
  expect(context.log.mock.calls.flat()).toEqual([
    'Xcode machine requested.',
    'Xcode machine ready.',
    'Source sent.',
    'Compiling app.',
    'App downloaded.',
  ]);
  expect(context.started).toHaveBeenCalledWith({ id: 'machine' });
  expect(sync).toHaveBeenCalledWith(
    '/staged',
    expect.objectContaining({ watch: false, install: false }),
  );
  assert.equal(sync.mock.calls[0]![1].include('ignored/path'), true);
  expect(xcodebuild).toHaveBeenCalledWith(
    { scheme: 'Demo', configuration: 'Debug', sdk: 'iphonesimulator' },
    { upload: { signedUploadUrl: 'upload' }, env: ['TOKEN=variable-secret'] },
  );
  expect(api.delete).toHaveBeenCalledBefore(api.get);
  expect(api.get).toHaveBeenCalledBefore(context.ended);
  expect(context.ended).toHaveBeenCalledBefore(sdk.download);
  expect(sdk.download).toHaveBeenCalledWith(
    expect.objectContaining({ url: 'download', destinationPath: output.artifactPath }),
  );
  expect(sdk.download).toHaveBeenCalledBefore(sdk.assets.delete);
  expect(sdk.assets.delete).toHaveBeenCalledWith('asset', expect.anything());
});

test('reports the machine while queued and waits for termination after delete', async () => {
  const { run, api, context } = setup();
  const status = (state: string) => ({ metadata: { id: 'machine' }, status: { state } });
  api.create.mockResolvedValue(status('creating'));
  api.get.mockResolvedValueOnce(status('ready')).mockResolvedValueOnce(status('terminating'));
  vi.useFakeTimers();
  try {
    const result = run();
    await vi.advanceTimersByTimeAsync(1);
    expect(context.started).toHaveBeenCalledWith({ id: 'machine' });
    expect(api.createClient).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.delete).toHaveBeenCalled();
    expect(context.ended).not.toHaveBeenCalled();
    api.get.mockResolvedValue({ status: { state: 'terminating' } });
    await vi.advanceTimersByTimeAsync(3000);
    expect(sdk.download).not.toHaveBeenCalled();
    api.get.mockResolvedValue({ status: { state: 'terminated' } });
    await vi.advanceTimersByTimeAsync(200);
    await result;
    expect(context.ended).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { platform: 'android' as BuildRequest['platform'] },
  { configuration: 'profile' as BuildRequest['configuration'] },
  { maxMinutes: 61 },
  { target: undefined },
  { projectDir: 'apps/demo' },
  { maxMinutes: 0 },
])('rejects unsupported fields before connecting %o', async (options) => {
  const { run } = setup();
  await expect(run(options)).rejects.toMatchObject({
    details: { reason: 'limrun_build_unsupported', dispatched: 'no' },
  });
  expect(sdk.connect).not.toHaveBeenCalled();
});

test('a build canceled while connecting selects no Xcode', async () => {
  const { run, api, controller, sync } = setup();
  const setXcode = vi.fn();
  api.createClient.mockImplementation(async () => (controller.abort(), { sync, setXcode }));
  await expect(run({ xcodeVersion: '27' })).rejects.toThrow();
  expect(setXcode).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
});

test.each(['sync', 'compile', 'download', 'abort'])('cleans up after %s', async (failure) => {
  const { run, api, context, sync, controller, xcodebuild, stream } = setup();
  if (failure === 'sync') sync.mockRejectedValue(new Error('sync'));
  if (failure === 'abort') sync.mockImplementation(() => controller.abort());
  if (failure === 'download') sdk.download.mockRejectedValue(new Error('download'));
  if (failure === 'compile') {
    stream.on.mockImplementation((_: string, append: (text: string) => void) =>
      append('syntax error instance-value'),
    );
    xcodebuild.mockReturnValue({ stdout: stream, stderr: stream, exitCode: 1, status: 'FAILED' });
  }
  const result = run();
  if (failure === 'compile') {
    await expect(result).rejects.toThrow(/syntax error \[REDACTED\]/);
    expect(context.stage.mock.calls[4]).toEqual([]);
    expect(context.stage.mock.invocationCallOrder[4]).toBeLessThan(
      api.get.mock.invocationCallOrder[0]!,
    );
  } else await expect(result).rejects.toThrow();
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(context.ended).toHaveBeenCalledTimes(1);
  expect(sdk.assets.delete).toHaveBeenCalledTimes(1);
});

test('reports uncertain termination separately from asset retention and still delivers the app', async () => {
  const { run, api, context } = setup();
  api.get.mockRejectedValue(new Error('lost'));
  sdk.assets.delete.mockRejectedValue(new Error('lost'));
  await expect(run()).resolves.toHaveProperty('artifactPath');
  expect(context.ended).not.toHaveBeenCalled();
  expect(context.log).toHaveBeenCalledWith(expect.stringContaining('source on machine'));
  expect(context.log).toHaveBeenCalledWith(expect.stringContaining('app asset'));
});

test('never retries a lost create or reports a known job', async () => {
  const { run, api, context } = setup();
  api.create.mockRejectedValue(new Error('lost'));
  await expect(run()).rejects.toHaveProperty('details.reason', 'limrun_api_failed');
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(api.list).toHaveBeenCalledExactlyOnceWith(
    { labelSelector: 'buildId=unique' },
    { signal: expect.any(AbortSignal) },
  );
  expect(context.started).not.toHaveBeenCalled();
  expect(context.ended).not.toHaveBeenCalled();
});

test('create recovery and termination together fit the cancellation grace', async () => {
  const { run, api, controller } = setup();
  vi.useFakeTimers();
  try {
    api.create.mockImplementation(async () => {
      controller.abort();
      throw new Error('lost');
    });
    api.list.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { items: [{ metadata: { id: 'machine', labels: { buildId: 'unique' } } }] };
    });
    api.get.mockResolvedValue({ status: { state: 'terminating' } });
    const result = expect(run()).rejects.toHaveProperty('details.reason', 'limrun_api_failed');
    await vi.advanceTimersByTimeAsync(9500);
    expect(api.delete).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await result;
  } finally {
    vi.useRealTimers();
  }
});

test('shortens a pending delete on cancel and clears its timers', async () => {
  const { run, controller, api, context } = setup();
  api.get.mockResolvedValue({ status: { state: 'terminating' } });
  vi.useFakeTimers();
  try {
    const result = expect(run()).rejects.toHaveProperty('name', 'AbortError');
    await vi.advanceTimersByTimeAsync(3200);
    controller.abort();
    await vi.advanceTimersByTimeAsync(4000);
    expect(api.get.mock.calls.length).toBeGreaterThan(30);
    await vi.advanceTimersByTimeAsync(3600);
    await result;
    expect(context.ended).not.toHaveBeenCalled();
    expect(sdk.download).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test.each(['Authorization', 'X-Account', 'missing options', 'wrong key', 'wrong address'])(
  'refuses an unverified SDK client before sending anything (%s)',
  async (scenario) => {
    const { run, api } = setup();
    if (scenario === 'Authorization' || scenario === 'X-Account')
      vi.stubEnv('LIMRUN_CUSTOM_HEADERS', `${scenario}: private-value`);
    else
      sdk.connect.mockImplementationOnce((client: Limrun) => {
        if (scenario === 'missing options') Reflect.deleteProperty(client, '_options');
        if (scenario === 'wrong key') client.apiKey = 'other';
        if (scenario === 'wrong address') client.baseURL = 'https://example.test';
      });
    await expect(run()).rejects.toMatchObject({
      message: 'Cannot verify the build account. Unset LIMRUN_CUSTOM_HEADERS before building.',
      details: { reason: 'limrun_build_custom_headers', dispatched: 'no' },
    });
    expect(api.create).not.toHaveBeenCalled();
    expect(sdk.fetch).not.toHaveBeenCalled();
  },
);

const responses = [400, 401, 402, 403, 404, 422, 429, 408, 499, 500];
test.each(responses)('classifies a create response of %i', async (status) => {
  const { run, api, context } = setup();
  const uncertain = [408, 499, 500].includes(status);
  api.create.mockRejectedValue({ status, error: { message: 'Quota exceeded for fixture' } });
  await assert.rejects(run(), ({ details, message }: AppError) => {
    assert.ok(details);
    assert.equal(details.dispatched, uncertain ? undefined : 'no');
    assert.equal(details.status, status);
    assert.ok(message.includes(String(status)));
    assert.doesNotMatch(message, /fixture/);
    if (details.dispatched === 'no') assert.match(message, /Quota exceeded for \[REDACTED\]/);
    return true;
  });
  expect(context.started).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
  expect(api.list).toHaveBeenCalledTimes(uncertain ? 1 : 0);
});

function failedBuild(...events: string[]) {
  const { run, xcodebuild, stream } = setup();
  const stdout = {
    on(_: string, append: (text: string) => void) {
      events.forEach(append);
    },
  };
  xcodebuild.mockReturnValue({ stdout, stderr: stream, exitCode: 1, status: 'FAILED' });
  return run();
}

test('keeps the Swift location and error between long runs of newline-free SDK events', async () => {
  const noise = Array<string>(150).fill('Compile ' + 'a'.repeat(160));
  const problem = "cannot convert value of type 'String' to specified type 'Int'";
  const location = `[x] /Users/limrun/work/source/app/ContentView.swift:72:19: ${problem}`;
  const diagnostic = '   |                   `- error: ' + problem;
  await expect(
    failedBuild(...noise, 'Compile Mini', location, diagnostic, ...noise, 'BUILD FAILED'),
  ).rejects.toMatchObject({
    message: `Xcode build failed. [x] app/ContentView.swift:72:19: ${problem}\n${diagnostic.trim()}`,
    details: { reason: 'limrun_build_failed' },
  });
});

test('shows only the redacted end of the log when there are no compiler errors', async () => {
  const end = 'Compile\n[REDACTED]\nBUILD FAILED';
  await expect(
    failedBuild(
      'a'.repeat(8192 - 'Compileinstan'.length),
      'Compile',
      'instan',
      'ce-value',
      'BUILD FAILED',
    ),
  ).rejects.toMatchObject({
    message: 'Xcode build failed. ' + 'a'.repeat(3999 - end.length) + '\n' + end,
  });
});

test.each([
  ['Demo.swift:1: ', 'error: bad instance-value\n'],
  ['Demo.swift:1: error:', ' bad instance-value\n'],
  ['Demo.swift:1: e', 'rr', 'or: bad instan', 'ce-value\n'],
])('reassembles a compiler line starting with %j before redacting it', async (...chunks) => {
  await expect(failedBuild(...chunks)).rejects.toMatchObject({
    message: 'Xcode build failed. Demo.swift:1: error: bad [REDACTED]',
  });
});

test('keeps the first 20 distinct compiler errors across chunks without streaming the log', async () => {
  const { run, xcodebuild, context } = setup();
  const stderr = {
    on(_: string, append: (text: string) => void) {
      append('Demo.swift:1: err');
      append(
        'or: bad instance-value fixture upload\nDemo.swift:1: error: bad instance-value fixture upload\n',
      );
    },
  };
  const stdout = {
    on(_: string, append: (text: string) => void) {
      for (let i = 2; i <= 21; i++) append('error: issue ' + i + '\n');
      append('noise'.repeat(3000));
    },
  };
  xcodebuild.mockReturnValue({ stdout, stderr, exitCode: 1, status: 'FAILED' });
  await assert.rejects(run(), (error: Error) => {
    assert.match(
      error.message,
      /Demo.swift:1: error: bad \[REDACTED\] \[REDACTED\] \[REDACTED\]\nerror: issue 2\n/,
    );
    assert.match(error.message, /issue 20$/);
    assert.doesNotMatch(error.message, /noise|issue 21|fixture|instance-value|upload/);
    return true;
  });
  expect(context.log.mock.calls.flat().join(' ')).not.toMatch(/error|noise/);
});

async function nestedApp(manifest = '{"dependencies":{"expo":"*"}}') {
  const sourceDir = await mkdtempForTest('build-input-');
  const dir = path.join(sourceDir, 'demo');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'package.json'), manifest);
  await fs.writeFile(path.join(dir, 'package-lock.json'), '{}');
  return { sourceDir, projectDir: 'demo' };
}

test('installs a nested app before the compile and syncs the entire staged repo', async () => {
  const { run, context, sync, install, xcodebuild } = setup();
  const source = await nestedApp();
  await run(source);
  expect(sync).toHaveBeenCalledWith(source.sourceDir, expect.anything());
  expect(install).toHaveBeenCalledExactlyOnceWith('npm ci', { cwd: 'demo', env: [] });
  expect(install).toHaveBeenCalledBefore(xcodebuild);
  const stages = context.stage.mock.calls.map(([name]) => name);
  expect(stages.filter((name) => name === 'compiling')).toHaveLength(1);
  expect(context.stage.mock.invocationCallOrder[stages.indexOf('compiling')]).toBeLessThan(
    install.mock.invocationCallOrder[0]!,
  );
  expect(xcodebuild.mock.calls[0]![1]).toMatchObject({ reactNative: { expoAppDir: 'demo' } });
});

test('builds a selected native project next to a broken package.json', async () => {
  const { run, install, xcodebuild } = setup();
  const source = await nestedApp('{');
  await fs.mkdir(path.join(source.sourceDir, 'demo', 'Demo.xcodeproj'));
  await run(source);
  expect(install).not.toHaveBeenCalled();
  expect(xcodebuild).toHaveBeenCalledOnce();
});

test('cancels a nested install and releases the machine', async () => {
  const { run, controller, api, install, xcodebuild, stream } = setup();
  const work = Promise.withResolvers<never>();
  const kill = vi.fn(async () => work.reject(controller.signal.reason));
  install.mockReturnValue(Object.assign(work.promise, { stdout: stream, stderr: stream, kill }));
  stream.on.mockImplementationOnce(() => controller.abort());
  await expect(run(await nestedApp())).rejects.toHaveProperty('name', 'AbortError');
  expect(kill).toHaveBeenCalledOnce();
  expect(api.delete).toHaveBeenCalledOnce();
  expect(xcodebuild).not.toHaveBeenCalled();
});

test('starts no install after a cancellation during the discovery', async () => {
  const { run, controller, context, install, xcodebuild } = setup();
  context.log.mockImplementation((line: string) => {
    if (line === 'Source sent.') controller.abort();
  });
  await expect(run(await nestedApp())).rejects.toHaveProperty('name', 'AbortError');
  expect(install).not.toHaveBeenCalled();
  expect(xcodebuild).not.toHaveBeenCalled();
});

test('reports the time limit when it ends a nested install', async () => {
  const { run, api, install } = setup();
  install.mockImplementation(() => {
    throw new Error('stream dropped');
  });
  api.get.mockResolvedValueOnce({
    status: { state: 'terminated', terminationReason: 'HardTimeout' },
  });
  await expect(run(await nestedApp())).rejects.toHaveProperty(
    'details.reason',
    'limrun_build_time_limit',
  );
});

test.each([
  ['Demo.xcworkspace', { workspace: 'apps/demo/Demo.xcworkspace' }, {}],
  ['ios/Demo.xcodeproj', { project: 'apps/demo/ios/Demo.xcodeproj' }, {}],
  ['package.json', {}, { reactNative: { expoAppDir: 'apps/demo' } }],
] as const)(
  'builds a nested %s while syncing the entire staged repo',
  async (file, settings, options) => {
    const { run, sync, xcodebuild } = setup();
    const sourceDir = await mkdtempForTest('build-input-');
    const projectDir = 'apps/demo';
    const dir = path.join(sourceDir, projectDir);
    await fs.mkdir(dir, { recursive: true });
    if (file === 'package.json')
      await fs.writeFile(path.join(dir, file), '{"dependencies":{"expo":"*"}}');
    else await fs.mkdir(path.join(dir, file), { recursive: true });
    await run({ sourceDir, projectDir });
    expect(sync).toHaveBeenCalledWith(sourceDir, expect.anything());
    expect(xcodebuild).toHaveBeenCalledWith(
      expect.objectContaining(settings),
      expect.objectContaining(options),
    );
  },
);

test('refuses ambiguous staged projects before connecting', async () => {
  const { run } = setup();
  const sourceDir = await mkdtempForTest('build-input-');
  for (const name of ['One', 'Two'])
    await fs.mkdir(path.join(sourceDir, 'demo', name + '.xcodeproj'), { recursive: true });
  await expect(run({ sourceDir, projectDir: 'demo' })).rejects.toMatchObject({
    details: { dispatched: 'no', reason: 'limrun_build_unsupported' },
  });
  expect(sdk.connect).not.toHaveBeenCalled();
});

test('reports cancellation before create without sending a request', async () => {
  const { run, controller, api } = setup();
  controller.abort();
  await expect(run()).rejects.toHaveProperty('details.dispatched', 'no');
  expect(api.create).not.toHaveBeenCalled();
});

test('cancels the compile stream and releases the machine once', async () => {
  const { run, controller, api, context, xcodebuild, stream } = setup();
  const work = Promise.withResolvers<never>();
  const kill = vi.fn(async () => work.reject(controller.signal.reason));
  xcodebuild.mockReturnValue(Object.assign(work.promise, { stdout: stream, stderr: stream, kill }));
  stream.on.mockImplementationOnce(() => controller.abort());
  await expect(run()).rejects.toHaveProperty('name', 'AbortError');
  expect(kill).toHaveBeenCalledOnce();
  expect(api.delete).toHaveBeenCalledOnce();
  expect(context.ended).toHaveBeenCalledOnce();
  expect(sdk.download).not.toHaveBeenCalled();
});

test.each(['found', 'delete failed', 'lookup failed', 'empty id'])(
  'recovers a lost create once (%s)',
  async (scenario) => {
    const { run, api, context } = setup();
    if (scenario === 'empty id') api.create.mockResolvedValue({ metadata: { id: ' ' } });
    else api.create.mockRejectedValue(new Error('lost'));
    if (scenario === 'lookup failed') api.list.mockRejectedValue(new Error('lookup'));
    else
      api.list.mockResolvedValue({
        items: [
          { metadata: { id: 'other', labels: { buildId: 'other' } } },
          { metadata: { id: 'recovered', labels: { buildId: 'unique' } } },
        ],
      });
    if (scenario === 'delete failed') api.delete.mockRejectedValue(new Error('lost delete'));
    await expect(run()).rejects.toHaveProperty(
      'details.reason',
      scenario === 'empty id' ? 'limrun_build_missing_id' : 'limrun_api_failed',
    );
    expect(api.list).toHaveBeenCalledOnce();
    expect(context.stage.mock.calls).toEqual([['queued'], []]);
    expect(context.stage.mock.invocationCallOrder[1]).toBeLessThan(
      api.list.mock.invocationCallOrder[0]!,
    );
    expect(api.createClient).not.toHaveBeenCalled();
    if (scenario === 'lookup failed') {
      expect(context.started).not.toHaveBeenCalled();
      expect(api.delete).not.toHaveBeenCalled();
    } else {
      expect(context.started).toHaveBeenCalledExactlyOnceWith({ id: 'recovered' });
      expect(api.delete).toHaveBeenCalledExactlyOnceWith('recovered', expect.anything());
      expect(context.started).toHaveBeenCalledBefore(api.delete);
    }
    expect(context.ended).toHaveBeenCalledTimes(
      scenario === 'found' || scenario === 'empty id' ? 1 : 0,
    );
  },
);

test.each(['HardTimeout', 'Unknown', 'gone'])(
  'distinguishes an interrupted compile from a compiler error (%s)',
  async (reason) => {
    const { run, api, context, xcodebuild } = setup();
    xcodebuild.mockImplementation(() => {
      throw new Error('stream dropped');
    });
    if (reason === 'gone') api.get.mockRejectedValueOnce({ status: 404 });
    else
      api.get.mockResolvedValueOnce({
        status: { state: 'terminating', terminationReason: reason },
      });
    const timedOut = reason === 'HardTimeout';
    await expect(run()).rejects.toMatchObject({
      message: timedOut
        ? 'The build hit the 9-minute limit.'
        : 'The machine stopped before the build finished. The 9-minute limit may have been reached.',
      details: { reason: timedOut ? 'limrun_build_time_limit' : 'limrun_build_stopped' },
    });
    expect(api.get).toHaveBeenCalledBefore(api.delete);
    expect(context.ended).toHaveBeenCalledOnce();
  },
);

test('reports invalid project metadata before connecting', async () => {
  const { run } = setup();
  const sourceDir = await mkdtempForTest('build-input-');
  await fs.mkdir(path.join(sourceDir, 'demo'));
  await fs.writeFile(path.join(sourceDir, 'demo', 'package.json'), '{');
  await expect(run({ sourceDir, projectDir: 'demo' })).rejects.toMatchObject({
    message: 'Invalid JSON in demo/package.json.',
    details: { reason: 'limrun_build_input_unreadable', dispatched: 'no' },
    cause: expect.any(SyntaxError),
  });
  expect(sdk.connect).not.toHaveBeenCalled();
});

test.each([
  [true, undefined, 'Lost stream [REDACTED]'],
  // This value is a part of the machine token.
  [true, { PART: 'ce-value' }, 'Lost stream [redacted]'],
  [false, undefined, 'The SDK timed out waiting for the build.'],
])(
  'reports an interrupted SDK result (incomplete=%s, variables=%o)',
  async (incomplete, variables, message) => {
    const { run, context, xcodebuild, stream } = setup();
    Object.assign(context, { variables });
    xcodebuild.mockReturnValue({
      stdout: stream,
      stderr: stream,
      exitCode: 1,
      status: 'FAILED',
      ...(incomplete
        ? { incomplete: { message: 'Lost stream instance-value' } }
        : { timedOut: true }),
    });
    await expect(run()).rejects.toMatchObject({
      details: { reason: 'limrun_build_stopped' },
      message,
    });
  },
);
