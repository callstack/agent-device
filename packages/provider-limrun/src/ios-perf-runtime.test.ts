import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  AppProfilingUnavailableError,
  type InstalledApp,
  type MemoryReport,
} from '@limrun/api/ios-client';
import type { PerformanceSample } from '@limrun/api/resources/session-artifacts';
import { createLimrunPlatformRuntimeOwner } from './app-log-runtime.ts';
import { limrunIosSimulator, limrunOwnerOptions, limrunScope } from './app-log-runtime.fixtures.ts';
import { createLimrunIosPerfOperations, type LimrunIosPerfSession } from './ios-perf-runtime.ts';
import { mkdtempForTest } from './tmp-dir.fixtures.ts';
import type { LimrunRuntimeSession } from './lease-ownership.ts';

const APP = 'com.example.app';
const TOKEN = 'instance-secret-token';

/**
 * One local instance endpoint for the performance stream. Each test scripts what a connection
 * receives; the endpoint records every connection and when the reader closed it.
 */
async function performanceEndpoint(
  serve: (connection: http.ServerResponse) => void | Promise<void>,
  status = 200,
) {
  const connections: Array<{ authorization?: string; closed: Promise<void> }> = [];
  const server = http.createServer((request, response) => {
    const closed = new Promise<void>((resolve) => response.on('close', () => resolve()));
    connections.push({ authorization: request.headers.authorization, closed });
    if (request.url !== '/session/performance/events' || status !== 200) {
      response.writeHead(request.url === '/session/performance/events' ? status : 404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.flushHeaders();
    void serve(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    connections,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function sendSample(connection: http.ServerResponse, overrides: Partial<PerformanceSample>) {
  connection.write(`data: ${JSON.stringify(sample(overrides))}\n\n`);
}

function sendReplayed(connection: http.ServerResponse) {
  connection.write('event: replayed\ndata: {}\n\n');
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
  session: Readonly<{
    apiUrl?: string;
    memoryReport?: unknown;
    listApps?: () => Promise<InstalledApp[]>;
  }>,
  signal = new AbortController().signal,
) {
  return createLimrunIosPerfOperations(
    () => ({
      platform: 'ios' as const,
      apiUrl: session.apiUrl ?? 'http://127.0.0.1:9',
      client: {
        memoryReport: session.memoryReport,
        listApps: session.listApps ?? (async () => [installedApp({ pid: 42 })]),
      } as LimrunIosPerfSession['client'],
      token: TOKEN,
    }),
    signal,
  );
}

function installedApp(overrides: Partial<InstalledApp>): InstalledApp {
  return { bundleId: APP, name: 'Example', installType: 'user', ...overrides };
}

test('a memory sample reads the first live sample of the session app, never a replayed one', async () => {
  const endpoint = await performanceEndpoint((connection) => {
    // The replay holds the app's previous run, with a larger footprint.
    sendSample(connection, { ts: 900, pid: 41, footprintBytes: 99_999 });
    sendReplayed(connection);
    // Live samples of another app and of a test runner are not the session app's.
    sendSample(connection, { ts: 1_900, bundleId: 'com.other.app' });
    sendSample(connection, { ts: 1_900, testRunner: true });
    sendSample(connection, { ts: 2_000, pid: 43, startedAt: 1_500 });
  });
  try {
    await expect(
      iosPerf({ apiUrl: endpoint.apiUrl }).perfMemorySample({ appId: APP }),
    ).resolves.toEqual({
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
    expect(endpoint.connections).toHaveLength(1);
    expect(endpoint.connections[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    await endpoint.connections[0]!.closed;
  } finally {
    await endpoint.close();
  }
});

test('a memory sample fails on a dropped stream instead of resuming into a stale replay', async () => {
  const endpoint = await performanceEndpoint((connection) => {
    sendSample(connection, { ts: 900 });
    sendReplayed(connection);
    // The connection drops before the app is sampled live; a resumed stream would replay
    // samples from a process that may have exited since.
    connection.destroy();
  });
  try {
    const result = await iosPerf({ apiUrl: endpoint.apiUrl }).perfMemorySample({ appId: APP });
    expect(result.metric).toMatchObject({
      available: false,
      reason: expect.stringContaining('disconnected before a live sample'),
    });
    expect(endpoint.connections).toHaveLength(1);
  } finally {
    await endpoint.close();
  }
});

test('a refused stream names its status and keeps the token out', async () => {
  const endpoint = await performanceEndpoint(() => {}, 404);
  try {
    const result = await iosPerf({ apiUrl: endpoint.apiUrl }).perfMemorySample({ appId: APP });
    expect(result.metric).toMatchObject({
      available: false,
      error: { hint: expect.stringContaining('does not serve'), details: { status: 404 } },
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(endpoint.connections).toHaveLength(1);
  } finally {
    await endpoint.close();
  }
});

test('a runtime without the replay marker never reports a sample as live', async () => {
  let sent!: () => void;
  const samplesSent = new Promise<void>((resolve) => (sent = resolve));
  const endpoint = await performanceEndpoint((connection) => {
    sendSample(connection, { ts: 2_000 });
    sent();
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = iosPerf({ apiUrl: endpoint.apiUrl }).perfMemorySample({ appId: APP });
    await samplesSent;
    await vi.waitFor(() => expect(endpoint.connections).toHaveLength(1));
    // Let the client parse the frame before the wait expires.
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({
      metric: {
        available: false,
        error: { hint: expect.stringContaining('predates live performance samples') },
      },
    });
    await endpoint.connections[0]!.closed;
  } finally {
    vi.useRealTimers();
    await endpoint.close();
  }
});

test('a system app is refused at once, because the instance never samples it', async () => {
  const appId = 'com.apple.Preferences';
  // The instance keeps streaming the XCTest runner, and lists Settings as a running system app.
  const endpoint = await performanceEndpoint((connection) => {
    sendReplayed(connection);
    sendSample(connection, { bundleId: 'com.example.xctrunner', testRunner: true });
  });
  try {
    const result = await iosPerf({
      apiUrl: endpoint.apiUrl,
      listApps: async () => [installedApp({ bundleId: appId, installType: 'system', pid: 7 })],
    }).perfMemorySample({ appId });
    expect(result.metric).toMatchObject({
      available: false,
      reason: expect.stringContaining('only apps you installed'),
      error: {
        code: 'UNSUPPORTED_OPERATION',
        hint: expect.stringContaining('Open an app you installed'),
        details: { reason: 'limrun_perf_system_app_not_sampled', appBundleId: appId },
      },
    });
  } finally {
    await endpoint.close();
  }
});

test.each<[string, () => Promise<InstalledApp[]>, Record<string, unknown>]>([
  [
    'an exited app reports that it is not running',
    async () => [installedApp({})],
    { reason: 'limrun_perf_app_not_running' },
  ],
  [
    'an unreadable inventory leaves the timeout to answer',
    async () => {
      throw new Error('inventory refused');
    },
    { appBundleId: APP },
  ],
])('%s', async (_name, listApps, details) => {
  let connected!: () => void;
  const streaming = new Promise<void>((resolve) => (connected = resolve));
  const endpoint = await performanceEndpoint((connection) => {
    // The replay still holds the exited process.
    sendSample(connection, { ts: 900 });
    sendReplayed(connection);
    connected();
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = iosPerf({ apiUrl: endpoint.apiUrl, listApps }).perfMemorySample({ appId: APP });
    await streaming;
    await vi.advanceTimersByTimeAsync(5_000);
    const { metric } = await pending;
    expect(metric).toMatchObject({ available: false, error: { code: 'COMMAND_FAILED', details } });
  } finally {
    vi.useRealTimers();
    await endpoint.close();
  }
});

test('a canceled memory sample rejects and closes the stream', async () => {
  const controller = new AbortController();
  const endpoint = await performanceEndpoint((connection) => {
    sendReplayed(connection);
    controller.abort(new Error('Request canceled'));
  });
  try {
    await expect(
      iosPerf({ apiUrl: endpoint.apiUrl }, controller.signal).perfMemorySample({ appId: APP }),
    ).rejects.toThrow('Request canceled');
    await endpoint.connections[0]!.closed;
  } finally {
    await endpoint.close();
  }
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
  const owner = createLimrunPlatformRuntimeOwner(
    limrunOwnerOptions({
      hasLiveSession: () => live,
      lifecycleSession: () =>
        live
          ? ({
              platform: 'ios',
              apiUrl: 'http://127.0.0.1:9',
              client: {},
              token: TOKEN,
            } as unknown as LimrunRuntimeSession)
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
  await binding[Symbol.asyncDispose]();
});
