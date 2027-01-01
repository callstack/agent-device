import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { listenOnLoopback, mkdtempForTestSync } from '@agent-device/test-kit';
import { reloadMetro, type ReloadMetroOptions } from './client-metro.ts';
import { createMetroReloadTestServer } from './metro-reload-server.fixtures.ts';
import { readMetroSession, recordPreparedMetroSession } from './metro-session-hints.ts';

type ServerOptions = Omit<Parameters<typeof createMetroReloadTestServer>[0], 'onReload'>;

const host = { env: {}, cwd: process.cwd() };

async function reloadAgainst(
  options: ServerOptions,
  reloadBody = 'OK',
  target: (port: number) => ReloadMetroOptions = (metroPort) => ({
    metroHost: '127.0.0.1',
    metroPort,
  }),
) {
  let reloads = 0;
  const { server, receivedMessages, close } = createMetroReloadTestServer({
    inspectorTargets: [],
    ...options,
    onReload: (_req, res) => {
      reloads += 1;
      res.end(reloadBody);
    },
  });
  const port = await listenOnLoopback(server);
  try {
    const outcome = await reloadMetro({ host, ...target(port) }).catch((error: unknown) => error);
    return { outcome, port, reloads, broadcasts: receivedMessages.length };
  } finally {
    await close();
  }
}

const app = { id: 'page-1', title: 'App', webSocketDebuggerUrl: 'ws://127.0.0.1/inspector' };

test('a reload fails and sends nothing when the dev server has no connected app', async () => {
  const { outcome, port, reloads, broadcasts } = await reloadAgainst({ peers: { result: {} } });
  assert.ok(outcome instanceof AppError);
  assert.equal(
    outcome.message,
    'No app is connected to this Metro server, so nothing was reloaded.',
  );
  assert.equal(outcome.details?.reason, 'metro_no_app_connected');
  assert.equal(
    outcome.details?.hint,
    `Run agent-device open <app> --relaunch --metro-port ${port}`,
  );
  assert.equal(reloads, 0);
  assert.equal(broadcasts, 0);
});

test.each<[string, string, (port: number) => ReloadMetroOptions]>([
  [
    'the address of the session',
    'Run agent-device open <app> --relaunch',
    (port) => ({ runtime: { bundleUrl: `http://127.0.0.1:${port}/` } }),
  ],
  [
    'a prepared session with a control address on localhost',
    'Run agent-device open <app> --relaunch',
    (port) => {
      const session = { stateDir: mkdtempForTestSync('metro-prepared-'), session: 'qa', host };
      recordPreparedMetroSession(session, {
        statusUrl: `http://localhost:${port}/status`,
        iosRuntime: { bundleUrl: 'https://metro.example/index.bundle?platform=ios' },
        androidRuntime: {},
      });
      return readMetroSession(session);
    },
  ],
  [
    // Reaches the loopback fixture, but is not an address a port alone leads back to.
    'another host',
    'Open the app again with --relaunch and the same Metro address you opened it with.',
    (metroPort) => ({ metroHost: '0.0.0.0', metroPort }),
  ],
])('a failed reload of %s hints without a Metro flag', async (_case, hint, target) => {
  const { outcome } = await reloadAgainst({ peers: { result: {} } }, 'OK', target);
  assert.ok(outcome instanceof AppError);
  assert.equal(outcome.details?.hint, hint);
  assert.doesNotMatch(hint, /--metro-/);
});

test.each<[string, ServerOptions]>([
  ['has a peer', { peers: { result: { 'socket#1': null } } }],
  ['answers getpeers with an error', { peers: { error: 'TypeError' } }],
  ['answers getpeers with no peers and an error', { peers: { result: {}, error: 'x' } }],
  ['answers getpeers in another protocol version', { peers: { version: 1, result: {} } }],
  ['does not answer getpeers', {}],
  ['refuses the message socket', { acceptMessageUpgrade: false }],
  ['lists a debuggable app that is no peer', { peers: { result: {} }, inspectorTargets: [app] }],
  ['has no peer and no inspector list', { peers: { result: {} }, inspectorTargets: undefined }],
])('a reload succeeds when the dev server %s', async (_case, options) => {
  const { outcome, port, reloads } = await reloadAgainst(options);
  assert.deepEqual(outcome, {
    reloaded: true,
    reloadUrl: `http://127.0.0.1:${port}/reload`,
    status: 200,
    body: 'OK',
    transport: 'http',
  });
  assert.equal(reloads, 1);
});

test('a reload without a global WebSocket still goes over HTTP', async () => {
  vi.stubGlobal('WebSocket', undefined);
  try {
    const { outcome, reloads } = await reloadAgainst({ peers: { result: {} } });
    assert.equal((outcome as { transport?: string }).transport, 'http');
    assert.equal(reloads, 1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a JSON answer that is no manifest stays a successful HTTP reload', async () => {
  const { outcome, broadcasts } = await reloadAgainst(
    { peers: { result: { 'socket#1': null } } },
    '{"status":"ok"}',
  );
  assert.equal((outcome as { transport?: string }).transport, 'http');
  assert.equal(broadcasts, 0);
});

test('a JSON manifest from /reload is not a reload, so the message socket carries it', async () => {
  const { outcome, broadcasts } = await reloadAgainst(
    { peers: { result: { 'socket#1': null } } },
    '{"id":"manifest","launchAsset":{}}',
  );
  assert.equal((outcome as { transport?: string }).transport, 'message-socket');
  assert.equal(broadcasts, 1);
});
