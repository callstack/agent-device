import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { StartNetworkCaptureInput } from '@agent-device/react-native';
import { createAgentDeviceClient } from '../index.ts';
import { createClientTransport, mkdtempForTestSync } from '@agent-device/test-kit';

const stateDirs: string[] = [];

afterEach(() => {
  for (const dir of stateDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** One `open` answered by a daemon at `daemonBaseUrl`; returns the capture starts it asked for. */
async function openWith(options: {
  platform: 'ios' | 'android';
  daemonBaseUrl: string;
  sessionStateDir?: string;
}): Promise<StartNetworkCaptureInput[]> {
  const stateDir = mkdtempForTestSync('agent-device-client-capture-');
  stateDirs.push(stateDir);
  const setup = createClientTransport(async () => ({
    ok: true,
    data: {
      session: 'qa',
      platform: options.platform,
      id: 'DEVICE-1',
      device: options.platform === 'ios' ? 'iPhone Air' : 'Pixel 9',
      kind: options.platform === 'ios' ? 'simulator' : 'emulator',
      appBundleId: 'com.example.app',
      ...(options.sessionStateDir ? { sessionStateDir: options.sessionStateDir } : {}),
    },
  }));
  const starts: StartNetworkCaptureInput[] = [];
  const client = createAgentDeviceClient(
    { ...setup.config, stateDir, daemonBaseUrl: options.daemonBaseUrl },
    {
      transport: setup.transport,
      host: { env: {}, cwd: stateDir },
      startReactNativeNetworkCapture: async (input) => void starts.push(input),
    },
  );
  await client.apps.open({ app: 'com.example.app', platform: options.platform });
  return starts;
}

const LOCAL = 'http://127.0.0.1:1';

test('a local iOS open starts the capture in the daemon session dir, with the device name', async () => {
  const [start, ...rest] = await openWith({
    platform: 'ios',
    daemonBaseUrl: LOCAL,
    sessionStateDir: '/state/sessions/qa',
  });
  assert.deepEqual(rest, []);
  assert.equal(start?.sessionStateDir, '/state/sessions/qa');
  assert.equal(start?.appId, 'com.example.app');
  assert.equal(start?.deviceName, 'iPhone Air');
  assert.equal(start?.metro.session, 'qa');
});

test('an Android open starts the capture without a device name the dev server would not report', async () => {
  const [start] = await openWith({
    platform: 'android',
    daemonBaseUrl: LOCAL,
    sessionStateDir: '/state/sessions/qa',
  });
  assert.equal(start?.appId, 'com.example.app');
  assert.equal(start?.deviceName, undefined);
});

test('a remote daemon, or an open without a session dir, starts no capture', async () => {
  assert.deepEqual(
    await openWith({
      platform: 'ios',
      daemonBaseUrl: 'https://daemon.example.test',
      sessionStateDir: '/state/sessions/qa',
    }),
    [],
  );
  assert.deepEqual(await openWith({ platform: 'ios', daemonBaseUrl: LOCAL }), []);
});
