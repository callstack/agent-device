import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { inspectorServer } from '../react-devtools/metro-inspector.fixtures.ts';
import { runNetworkCaptureWorker } from './network-capture-worker.ts';
import {
  networkCapturePaths,
  readNetworkCaptureData,
  writeNetworkCaptureFile,
} from './network-capture-state.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const DETAIL_BODY = '{"id":"p1","price":{"amount":3950,"currency":"USD"}}';

/** A dev server that lists one runtime of the bench app and answers its debugger. */
async function devServer(options: { multipleDebuggers?: boolean; refuseNetwork?: boolean } = {}) {
  const server = await inspectorServer(
    (message) => {
      if (message.method === 'Network.enable') {
        if (options.refuseNetwork) return { error: { message: "'Network.enable' wasn't found" } };
        setTimeout(() => sendDetailRequest(server.push), 20);
        return { result: {} };
      }
      if (message.method === 'Network.getResponseBody') {
        return { result: { body: DETAIL_BODY, base64Encoded: false } };
      }
      return { result: {} };
    },
    (port) => [
      {
        id: 'dev-1',
        title: 'com.benchshop.r1',
        appId: 'com.benchshop.r1',
        deviceName: 'iPhone 17',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/inspector/debug?device=dev&page=1`,
        reactNative: {
          logicalDeviceId: 'dev',
          capabilities: { supportsMultipleDebuggers: options.multipleDebuggers ?? true },
        },
      },
    ],
  );
  cleanups.push(() => server.close());
  return server;
}

function sendDetailRequest(push: (message: object) => void): void {
  const url = 'http://127.0.0.1:8797/products/p1';
  push({
    method: 'Network.requestWillBeSent',
    params: { requestId: 'r1', request: { url, method: 'GET' }, timestamp: 1, wallTime: 1 },
  });
  push({
    method: 'Network.responseReceived',
    params: { requestId: 'r1', response: { url, status: 200, mimeType: 'application/json' } },
  });
  push({ method: 'Network.loadingFinished', params: { requestId: 'r1', timestamp: 1.004 } });
}

function startWorker(port: number, daemonPid?: number) {
  const root = mkdtempForTestSync('rn-network-worker-');
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  if (daemonPid !== undefined) {
    fs.writeFileSync(path.join(root, 'daemon.json'), JSON.stringify({ pid: daemonPid }));
  }
  const sessionStateDir = path.join(root, 'sessions', 'cwd_1_ios');
  const paths = networkCapturePaths(sessionStateDir);
  writeNetworkCaptureFile(paths.control, {
    version: 1,
    token: 'run-1',
    appId: 'com.benchshop.r1',
    deviceName: 'iPhone 17',
    serverUrl: `http://127.0.0.1:${port}/`,
    startedAt: Date.now(),
  });
  const worker = runNetworkCaptureWorker({
    sessionStateDir,
    token: 'run-1',
    host: { env: {}, cwd: root },
  });
  return { paths, worker, root };
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a capture publishes the request and its body, and ends with its control record', async () => {
  const server = await devServer();
  const { paths, worker } = startWorker(server.port);
  const data = await waitFor(() => {
    const current = readNetworkCaptureData(paths);
    return current?.requests[0]?.responseBody ? current : undefined;
  });
  assert.equal(data.state, 'capturing');
  assert.equal(data.requests[0]?.status, 200);
  assert.equal(data.requests[0]?.responseBody, DETAIL_BODY);

  fs.rmSync(paths.control);
  await worker;
  assert.equal(fs.existsSync(paths.data), false);
}, 10_000);

test('a capture ends when the daemon that owns its session is replaced', async () => {
  // Nothing listens on port 9, so the worker keeps searching while its daemon lives.
  const { paths, worker, root } = startWorker(9, process.pid);
  await waitFor(() => readNetworkCaptureData(paths));
  fs.writeFileSync(path.join(root, 'daemon.json'), JSON.stringify({ pid: 2 ** 22 + 1 }));
  await worker;
  assert.equal(fs.existsSync(paths.data), false);
  assert.equal(fs.existsSync(paths.control), true);
}, 10_000);

test('a runtime that serves one debugger is left alone and named', async () => {
  const server = await devServer({ multipleDebuggers: false });
  const { paths, worker } = startWorker(server.port);
  await worker;
  assert.equal(readNetworkCaptureData(paths)?.state, 'unavailable');
  assert.equal(readNetworkCaptureData(paths)?.reason, 'single-debugger');
  assert.deepEqual(server.origins, []);
});

test('a runtime that refuses Network.enable is named and not retried', async () => {
  const server = await devServer({ refuseNetwork: true });
  const { paths, worker } = startWorker(server.port);
  await worker;
  assert.equal(readNetworkCaptureData(paths)?.reason, 'network-domain-unavailable');
  assert.equal(server.origins.length, 1);
});
