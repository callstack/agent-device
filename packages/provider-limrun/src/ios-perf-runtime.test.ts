import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { AppProfilingUnavailableError, type MemoryReport } from '@limrun/api/ios-client';
import type { PerformanceSample } from '@limrun/api/resources/session-artifacts';
import { createLimrunPlatformRuntimeOwner } from './app-log-runtime.ts';
import { limrunIosSimulator, limrunOwnerOptions, limrunScope } from './app-log-runtime.fixtures.ts';
import { createLimrunIosPerfOperations, type LimrunIosPerfSession } from './ios-perf-runtime.ts';
import { mkdtempForTest } from './tmp-dir.fixtures.ts';
import type { LimrunRuntimeSession } from './lease-ownership.ts';

const APP = 'com.example.app';
const TOKEN = 'instance-secret-token';

type StreamHandlers = Parameters<LimrunIosPerfSession['client']['streamPerformance']>[0];

function performanceStream() {
  const handlers: StreamHandlers[] = [];
  const close = vi.fn();
  const streamPerformance = vi.fn((next: StreamHandlers) => {
    handlers.push(next);
    return close;
  });
  return {
    streamPerformance,
    close,
    get handlers(): StreamHandlers {
      const current = handlers.at(-1);
      if (!current) throw new Error('No performance stream is open');
      return current;
    },
  };
}

function sample(overrides: Partial<PerformanceSample>): PerformanceSample {
  return {
    ts: 1_000,
    bundleId: APP,
    pid: 42,
    startedAt: 500,
    footprintBytes: 10_000,
    peakFootprintBytes: 20_000,
    threadCount: 8,
    ...overrides,
  };
}

function iosPerf(
  client: Partial<LimrunIosPerfSession['client']>,
  signal = new AbortController().signal,
) {
  return createLimrunIosPerfOperations(
    () => ({
      platform: 'ios' as const,
      client: client as LimrunIosPerfSession['client'],
      token: TOKEN,
    }),
    signal,
  );
}

test('a memory sample reads the first live sample of the session app, never a replayed one', async () => {
  const stream = performanceStream();
  const pending = iosPerf(stream).perfMemorySample({ appId: APP });
  await vi.waitFor(() => expect(stream.streamPerformance).toHaveBeenCalledTimes(1));
  // The replay holds the app's previous run, with a larger footprint.
  stream.handlers.onSample(sample({ ts: 900, pid: 41, footprintBytes: 99_999 }));
  stream.handlers.onReplayed?.();
  // Live samples of another app and of a test runner are not the session app's.
  stream.handlers.onSample(sample({ ts: 1_900, bundleId: 'com.other.app' }));
  stream.handlers.onSample(sample({ ts: 1_900, testRunner: true }));
  // A reconnect replays what was already seen; it is not live either.
  stream.handlers.onSample(sample({ ts: 900, pid: 41, footprintBytes: 99_999 }));
  stream.handlers.onSample(sample({ ts: 2_000, pid: 43, startedAt: 1_500 }));

  await expect(pending).resolves.toEqual({
    metric: {
      available: true,
      footprintBytes: 10_000,
      peakFootprintBytes: 20_000,
      pid: 43,
      processStartedAt: new Date(1_500).toISOString(),
      measuredAt: new Date(2_000).toISOString(),
    },
    sampling: expect.objectContaining({ unit: 'bytes', primaryField: 'footprintBytes' }),
  });
  expect(stream.close).toHaveBeenCalledTimes(1);
});

test('a memory sample closes the stream when the stream fails, and keeps the token out', async () => {
  const stream = performanceStream();
  const pending = iosPerf(stream).perfMemorySample({ appId: APP });
  await vi.waitFor(() => expect(stream.streamPerformance).toHaveBeenCalledTimes(1));
  stream.handlers.onError?.(new Error(`instance rejected Bearer ${TOKEN}`));

  const result = await pending;
  expect(result.metric).toMatchObject({ available: false });
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(stream.close).toHaveBeenCalledTimes(1);
});

test('a memory sample gives up when no live sample arrives, and closes the stream', async () => {
  vi.useFakeTimers();
  try {
    const stream = performanceStream();
    const pending = iosPerf(stream).perfMemorySample({ appId: APP });
    await vi.waitFor(() => expect(stream.streamPerformance).toHaveBeenCalledTimes(1));
    // A runtime without the replay signal sends samples that cannot be told live.
    stream.handlers.onSample(sample({ ts: 2_000 }));
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pending).resolves.toMatchObject({
      metric: { available: false, reason: expect.stringContaining('No live performance sample') },
    });
    expect(stream.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test('a canceled memory sample rejects and closes the stream', async () => {
  const controller = new AbortController();
  const stream = performanceStream();
  const pending = iosPerf(stream, controller.signal).perfMemorySample({ appId: APP });
  await vi.waitFor(() => expect(stream.streamPerformance).toHaveBeenCalledTimes(1));
  controller.abort(new Error('Request canceled'));

  await expect(pending).rejects.toThrow('Request canceled');
  expect(stream.close).toHaveBeenCalledTimes(1);
});

test('a stream that fails while opening is closed once it returns', async () => {
  const close = vi.fn();
  const operations = iosPerf({
    streamPerformance: (handlers) => {
      handlers.onError?.(new Error('performance stream unavailable'));
      return close;
    },
  });

  await expect(operations.perfMemorySample({ appId: APP })).resolves.toMatchObject({
    metric: { available: false, reason: 'performance stream unavailable' },
  });
  expect(close).toHaveBeenCalledTimes(1);
});

test('a memory snapshot saves the memory report as its own text artifact kind', async () => {
  const artifactsDir = await mkdtempForTest('limrun-memory-report-');
  const report: MemoryReport = {
    bundleId: APP,
    pid: 42,
    footprintBytes: 10_000,
    peakFootprintBytes: 20_000,
    leakCount: 2,
    leakedBytes: 64,
    leaks: 'leaks report',
    heap: 'heap report',
    regions: 'vmmap report',
  };
  const memoryReport = vi.fn(async () => report);
  const result = await iosPerf({ memoryReport }).perfMemorySnapshot({ appId: APP, artifactsDir });

  expect(memoryReport).toHaveBeenCalledWith({ bundleId: APP });
  const artifact = result.artifact as Record<string, unknown>;
  expect(artifact).toMatchObject({
    available: true,
    kind: 'memory-report',
    appBundleId: APP,
    pid: 42,
    footprintBytes: 10_000,
    leakCount: 2,
    leakedBytes: 64,
  });
  expect(path.dirname(artifact.path as string)).toBe(artifactsDir);
  const text = await fs.readFile(artifact.path as string, 'utf8');
  expect(text).toContain('== leaks ==\nleaks report');
  expect(text).toContain('== heap -s ==\nheap report');
  expect(text).toContain('== vmmap --summary ==\nvmmap report');
  expect(artifact.sizeBytes).toBe(Buffer.byteLength(text));
});

const REPORT: MemoryReport = {
  bundleId: APP,
  pid: 42,
  footprintBytes: 10_000,
  peakFootprintBytes: 20_000,
  leaks: 'leaks report',
  heap: 'heap report',
  regions: 'vmmap report',
};

test('a memory snapshot canceled at its last step before the write keeps the existing file', async () => {
  const artifactsDir = await mkdtempForTest('limrun-memory-report-');
  const outPath = path.join(artifactsDir, 'memory-report.txt');
  await fs.writeFile(outPath, 'previous report');
  const controller = new AbortController();
  const mkdir = fs.mkdir;
  // The directory step is the last await before the synchronous publish; cancel during it.
  const spy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
    controller.abort(new Error('Request canceled'));
    return await mkdir(...args);
  });
  try {
    const operations = iosPerf({ memoryReport: async () => REPORT }, controller.signal);
    await expect(
      operations.perfMemorySnapshot({ appId: APP, artifactsDir, outPath }),
    ).rejects.toThrow('Request canceled');
  } finally {
    spy.mockRestore();
  }
  expect(await fs.readFile(outPath, 'utf8')).toBe('previous report');
  expect(await fs.readdir(artifactsDir)).toEqual(['memory-report.txt']);
});

test('a memory snapshot that cannot publish leaves no temporary file', async () => {
  const artifactsDir = await mkdtempForTest('limrun-memory-report-');
  // A directory at the destination makes the rename fail after the temporary file is written.
  const outPath = path.join(artifactsDir, 'occupied');
  await fs.mkdir(outPath);
  const operations = iosPerf({ memoryReport: async () => REPORT });

  await expect(
    operations.perfMemorySnapshot({ appId: APP, artifactsDir, outPath }),
  ).rejects.toThrow();
  expect(await fs.readdir(artifactsDir)).toEqual(['occupied']);
  expect(await fs.readdir(outPath)).toEqual([]);
});

test('a memgraph snapshot on Limrun iOS reports unavailable without calling the instance', async () => {
  const memoryReport = vi.fn();
  const result = await iosPerf({ memoryReport }).perfMemorySnapshot({
    appId: APP,
    kind: 'memgraph',
    artifactsDir: '/unused',
  });

  expect(result.artifact).toMatchObject({
    available: false,
    kind: 'memgraph',
    hint: expect.stringContaining('--kind memory-report'),
  });
  expect(memoryReport).not.toHaveBeenCalled();
});

test.each([
  [Object.assign(new Error('busy'), { status: 409 }), 409, 'Another stack sample'],
  [Object.assign(new Error('not running'), { status: 422 }), 422, 'The app is not running'],
  [new AppProfilingUnavailableError(), 404, 'predates memory reports'],
])('a refused memory report names its status and what to do', async (error, status, hint) => {
  const operations = iosPerf({
    memoryReport: async () => {
      throw error;
    },
  });

  await expect(
    operations.perfMemorySnapshot({ appId: APP, artifactsDir: '/unused' }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { status, hint: expect.stringContaining(hint) },
  });
});

test('a live iOS owner admits memory reads only, and refuses them after the lease ends', async () => {
  let live = true;
  const stream = performanceStream();
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      hasLiveSession: () => live,
      lifecycleSession: () =>
        live
          ? ({ platform: 'ios', client: stream, token: TOKEN } as unknown as LimrunRuntimeSession)
          : undefined,
    }),
  );
  const binding = await owner.bind({
    device: limrunIosSimulator,
    intent: { kind: 'ordinary' },
    scope: limrunScope,
  });
  for (const operation of ['perfMemorySample', 'perfMemorySnapshot'] as const) {
    expect(binding.facts.operations[operation]).toEqual({ available: true });
    expect(binding.operations[operation]).toBeTypeOf('function');
  }
  for (const operation of ['perfFrames', 'perfNativeCaptureStart', 'perfProfileReport'] as const) {
    expect(binding.facts.operations[operation].available).toBe(false);
    expect(binding.operations[operation]).toBeUndefined();
  }
  live = false;
  await expect(binding.operations.perfMemorySample!({ appId: APP })).rejects.toMatchObject({
    code: 'DEVICE_NOT_FOUND',
  });
  expect(stream.streamPerformance).not.toHaveBeenCalled();
  await binding[Symbol.asyncDispose]();
});
