import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import type { MetroInspectorTarget } from '../react-devtools/metro-inspector.ts';
import { startReactNativeNetworkCapture } from './network-capture.ts';
import { runNetworkCaptureWorker, selectSessionRuntime } from './network-capture-worker.ts';
import {
  networkCapturePaths,
  readNetworkCaptureControl,
  readNetworkCaptureData,
  writeNetworkCaptureFile,
} from './network-capture-state.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function session() {
  const root = mkdtempForTestSync('rn-network-capture-');
  dirs.push(root);
  const sessionStateDir = path.join(root, 'sessions', 'cwd_1_ios');
  const input = {
    sessionStateDir,
    appId: 'com.benchshop.r1',
    deviceName: 'iPhone 17',
    metro: {
      stateDir: root,
      session: 'default',
      host: { env: { HOME: root }, cwd: root },
    },
  };
  const paths = networkCapturePaths(sessionStateDir);
  return { input, paths, capturePath: paths.control };
}

function recorder() {
  const spawned: string[] = [];
  return { spawned, spawn: (_path: string, token: string) => void spawned.push(token) };
}

test('an open whose dev server does not answer starts nothing and writes no record', async () => {
  const { input, capturePath } = session();
  const { spawned, spawn } = recorder();
  await startReactNativeNetworkCapture(input, {
    listTargets: async () => {
      throw new Error('ECONNREFUSED');
    },
    spawn,
  });
  assert.deepEqual(spawned, []);
  assert.equal(fs.existsSync(capturePath), false);
});

test('an answering dev server starts one worker, and a second open of the app keeps it', async () => {
  const { input, paths } = session();
  const { spawned, spawn } = recorder();
  const listTargets = async () => [];
  await startReactNativeNetworkCapture(input, { listTargets, spawn });
  await startReactNativeNetworkCapture(input, { listTargets, spawn });
  assert.equal(spawned.length, 1);
  const record = readNetworkCaptureControl(paths);
  assert.equal(record?.token, spawned[0]);
  assert.equal(record?.appId, 'com.benchshop.r1');
  assert.equal(record?.serverUrl, 'http://localhost:8081/');
  assert.equal(fs.existsSync(paths.data), false);
});

test('opening another app replaces the control record with a new run', async () => {
  const { input, paths } = session();
  const { spawned, spawn } = recorder();
  const listTargets = async () => [];
  await startReactNativeNetworkCapture(input, { listTargets, spawn });
  await startReactNativeNetworkCapture(
    { ...input, appId: 'com.example.other' },
    { listTargets, spawn },
  );
  assert.equal(spawned.length, 2);
  assert.equal(readNetworkCaptureControl(paths)?.token, spawned[1]);
});

test('a spawn failure leaves no record behind', async () => {
  const { input, capturePath } = session();
  await startReactNativeNetworkCapture(input, {
    listTargets: async () => [],
    spawn: () => {
      throw new Error('entrypoint not found');
    },
  });
  assert.equal(fs.existsSync(capturePath), false);
});

test('a worker whose control record is removed deletes its data and exits', async () => {
  const { input, paths } = session();
  writeNetworkCaptureFile(paths.control, {
    version: 1,
    token: 'run-1',
    appId: 'com.benchshop.r1',
    // Nothing listens here, so the worker keeps searching until the session ends.
    serverUrl: 'http://127.0.0.1:9/',
    startedAt: Date.now(),
  });
  const worker = runNetworkCaptureWorker({
    sessionStateDir: input.sessionStateDir,
    token: 'run-1',
    host: input.metro.host,
  });
  while (!readNetworkCaptureData(paths)) await new Promise((resolve) => setTimeout(resolve, 10));
  fs.rmSync(paths.control);
  await worker;
  assert.equal(fs.existsSync(paths.data), false);
  assert.equal(fs.existsSync(paths.control), false);
}, 10_000);

function runtime(id: string, deviceName: string): MetroInspectorTarget {
  return {
    id,
    title: 'com.benchshop.r1',
    appId: 'com.benchshop.r1',
    deviceName,
    webSocketDebuggerUrl: `ws://127.0.0.1:8081/inspector/debug?device=${id}&page=1`,
    reactNative: { logicalDeviceId: id.split('-')[0] },
  };
}

test('the session device name picks one app among several devices and never another device', () => {
  const targets = [runtime('a-1', 'iPhone 17'), runtime('b-1', 'r4-netcdp')];
  assert.equal(
    selectSessionRuntime(targets, { appId: 'com.benchshop.r1', deviceName: 'r4-netcdp' })?.id,
    'b-1',
  );
  // The session's own device has no runtime yet: another device's runtime is not taken instead.
  assert.equal(
    selectSessionRuntime([runtime('a-1', 'iPhone 17')], {
      appId: 'com.benchshop.r1',
      deviceName: 'r4-netcdp',
    }),
    undefined,
  );
  // Without a device name (Android reports a model), the app id alone has to be unique.
  assert.equal(selectSessionRuntime(targets, { appId: 'com.benchshop.r1' }), undefined);
  assert.equal(
    selectSessionRuntime([runtime('a-1', 'sdk_gphone64_arm64')], { appId: 'com.benchshop.r1' })?.id,
    'a-1',
  );
});
