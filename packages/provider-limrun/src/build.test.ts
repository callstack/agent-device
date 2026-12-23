import assert from 'node:assert/strict';
import { afterEach, expect, test, vi } from 'vitest';
import type { BuildContext, BuildRequest } from 'agent-device/plugins';
import { limrunPlugin } from './plugin.ts';

const sdk = vi.hoisted(() => ({
  connect: vi.fn(),
  xcodeInstances: { create: vi.fn(), get: vi.fn(), delete: vi.fn(), createClient: vi.fn() },
  assets: { getOrCreate: vi.fn(), delete: vi.fn() },
  download: vi.fn(),
}));
vi.mock('@limrun/api', () => ({
  default: class {
    constructor(options: unknown) {
      sdk.connect(options);
    }
    xcodeInstances = sdk.xcodeInstances;
    assets = sdk.assets;
  },
}));
vi.mock('./download-file.ts', () => ({ downloadLimrunFile: sdk.download }));
afterEach(() => vi.resetAllMocks());

function setup() {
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
  api.get.mockResolvedValue({ status: { state: 'terminated' } });
  const sync = vi.fn().mockResolvedValue({});
  const stream = { on: vi.fn() };
  const xcodebuild = vi
    .fn()
    .mockReturnValue({ stdout: stream, stderr: stream, exitCode: 0, status: 'SUCCEEDED' });
  api.createClient.mockResolvedValue({ sync, xcodebuild });
  sdk.assets.getOrCreate.mockResolvedValue({
    id: 'asset',
    signedUploadUrl: 'upload',
    signedDownloadUrl: 'download',
  });
  sdk.assets.delete.mockResolvedValue(undefined);
  return { api, run, context, controller, sync, xcodebuild, stream };
}

test('creates one cold, labelled, time-limited machine, syncs every staged path and deletes both resources', async () => {
  const { run, api, context, sync, xcodebuild } = setup();
  const output = await run();
  expect(sdk.connect).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: 'fixture', maxRetries: 0, logLevel: 'off' }),
  );
  expect(api.create).toHaveBeenCalledWith(
    {
      wait: false,
      reuseIfExists: false,
      metadata: { labels: { buildId: 'unique' } },
      spec: { hardTimeout: '9m', role: { permissions: [] } },
    },
    { signal: context.signal },
  );
  expect(context.started).toHaveBeenCalledWith({ id: 'machine' });
  expect(sync).toHaveBeenCalledWith(
    '/staged',
    expect.objectContaining({ watch: false, install: false }),
  );
  assert.equal(sync.mock.calls[0]![1].include('ignored/path'), true);
  expect(xcodebuild).toHaveBeenCalledWith(
    { scheme: 'Demo', configuration: 'Debug', sdk: 'iphonesimulator' },
    { upload: { signedUploadUrl: 'upload' } },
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
    await vi.advanceTimersByTimeAsync(200);
    await result;
    expect(context.ended).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { platform: 'android' as const },
  { target: undefined },
  { projectDir: 'apps/demo' },
  { maxMinutes: 0 },
])('rejects unsupported fields before connecting %o', async (options) => {
  const { run } = setup();
  await expect(run(options)).rejects.toHaveProperty('details.reason', 'limrun_build_unsupported');
  expect(sdk.connect).not.toHaveBeenCalled();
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
  if (failure === 'compile') await expect(result).rejects.toThrow(/syntax error \[REDACTED\]/);
  else await expect(result).rejects.toThrow();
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
  expect(context.started).not.toHaveBeenCalled();
  expect(context.ended).not.toHaveBeenCalled();
});
