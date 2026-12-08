import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import type { MetroInspectorTarget } from '../react-devtools/metro-inspector.ts';
import { readReactNativeNetwork } from './network-capture.ts';
import { selectSessionRuntime } from './network-capture-worker.ts';
import {
  NETWORK_CAPTURE_REASONS,
  readNetworkCaptureRecord,
  writeNetworkCaptureRecord,
  type NetworkCaptureRecord,
} from './network-capture-state.ts';

const stateDirs: string[] = [];

afterEach(() => {
  for (const dir of stateDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sessionWith(record?: Partial<NetworkCaptureRecord>) {
  const stateDir = mkdtempForTestSync('rn-network-capture-');
  stateDirs.push(stateDir);
  const scope = { stateDir, session: 'default' };
  if (record) {
    writeNetworkCaptureRecord(scope, {
      version: 1,
      token: 'run-1',
      session: 'default',
      appId: 'com.benchshop.r1',
      startedAt: Date.now() - 5_000,
      heartbeatAt: Date.now(),
      state: 'capturing',
      requests: [],
      dropped: 0,
      ...record,
    });
  }
  return { scope, options: { stateDir, session: 'default', host: { env: {}, cwd: stateDir } } };
}

const request = { limit: 25, include: 'body' } as const;

test('a session without a capture keeps the app-log reader', async () => {
  const { options } = sessionWith();
  assert.deepEqual(await readReactNativeNetwork(options, request), { kind: 'none' });
});

test('a live capture answers with its requests and when it started recording', async () => {
  const capturingSince = Date.parse('2026-12-08T15:10:02.173Z');
  const { options } = sessionWith({
    capturingSince,
    requests: [
      {
        requestId: 'r1',
        url: 'http://127.0.0.1:8797/products/p1',
        method: 'GET',
        startedAt: capturingSince + 1_000,
        startedTimestamp: 1_000,
        endedTimestamp: 1_004,
        status: 200,
        responseBody: '{"price":{"amount":3950,"currency":"USD"}}',
      },
    ],
  });
  const read = await readReactNativeNetwork(options, request);
  assert.ok(read.kind === 'dump');
  assert.equal(read.dump.backend, 'react-native-devtools');
  assert.equal(read.dump.entries[0]?.responseBody, '{"price":{"amount":3950,"currency":"USD"}}');
  assert.equal(read.dump.entries[0]?.durationMs, 4);
  assert.match(read.dump.notes[0] ?? '', /recorded since 2026-12-08T15:10:02\.173Z/);
});

test('a capture that lost its runtime still answers, and says it is disconnected', async () => {
  const { options } = sessionWith({ capturingSince: Date.now() - 1_000, state: 'searching' });
  const read = await readReactNativeNetwork(options, request);
  assert.ok(read.kind === 'dump');
  assert.ok(read.dump.notes.some((note) => note.includes('disconnected')));
});

test('a runtime that allows one debugger falls back with a note naming the reason', async () => {
  const { options } = sessionWith({
    state: 'unavailable',
    reason: NETWORK_CAPTURE_REASONS.singleDebugger.reason,
    heartbeatAt: 0,
  });
  const read = await readReactNativeNetwork(options, request);
  assert.ok(read.kind === 'unavailable');
  assert.equal(read.reason, 'react_native_single_debugger');
});

test('an app with no React Native runtime falls back silently and is not searched again', async () => {
  const { scope, options } = sessionWith({
    state: 'unavailable',
    reason: NETWORK_CAPTURE_REASONS.noRuntime.reason,
    heartbeatAt: 0,
  });
  assert.deepEqual(await readReactNativeNetwork(options, request), { kind: 'none' });
  assert.equal(readNetworkCaptureRecord(scope)?.token, 'run-1');
});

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

test('the session device name picks one app among several devices', () => {
  const targets = [runtime('a-1', 'iPhone 17'), runtime('b-1', 'r4-netcdp')];
  assert.equal(
    selectSessionRuntime(targets, { appId: 'com.benchshop.r1', deviceName: 'r4-netcdp' })?.id,
    'b-1',
  );
  assert.equal(selectSessionRuntime(targets, { appId: 'com.benchshop.r1' }), undefined);
  assert.equal(
    selectSessionRuntime([runtime('a-1', 'sdk_gphone64_arm64')], {
      appId: 'com.benchshop.r1',
      deviceName: 'Pixel 9',
    })?.id,
    'a-1',
  );
});

test('a session whose name maps to the same file does not read another session record', async () => {
  const { scope, options } = sessionWith();
  const owner = { ...scope, session: 'bench/a' };
  writeNetworkCaptureRecord(owner, {
    version: 1,
    token: 'run-1',
    session: owner.session,
    appId: 'com.benchshop.r1',
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    capturingSince: Date.now(),
    state: 'capturing',
    requests: [],
    dropped: 0,
  });
  assert.equal(readNetworkCaptureRecord(owner)?.token, 'run-1');
  assert.equal(readNetworkCaptureRecord({ ...scope, session: 'bench_a' }), undefined);
  assert.deepEqual(await readReactNativeNetwork({ ...options, session: 'bench_a' }, request), {
    kind: 'none',
  });
});
