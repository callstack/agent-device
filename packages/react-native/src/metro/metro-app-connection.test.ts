import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { listenOnLoopback } from '@agent-device/test-kit';
import { reloadMetro } from './client-metro.ts';
import { createMetroReloadTestServer } from './metro-reload-server.fixtures.ts';

type ServerOptions = Omit<Parameters<typeof createMetroReloadTestServer>[0], 'onReload'>;

async function reloadAgainst(options: ServerOptions, reloadBody = 'OK') {
  let reloads = 0;
  const { server, receivedMessages, close } = createMetroReloadTestServer({
    ...options,
    onReload: (_req, res) => {
      reloads += 1;
      res.end(reloadBody);
    },
  });
  const port = await listenOnLoopback(server);
  try {
    const outcome = await reloadMetro({ metroHost: '127.0.0.1', metroPort: port }).catch(
      (error: unknown) => error,
    );
    return { outcome, port, reloads, broadcasts: receivedMessages.length };
  } finally {
    await close();
  }
}

const app = { id: 'page-1', title: 'App', webSocketDebuggerUrl: 'ws://127.0.0.1/inspector' };

test('a reload fails and sends nothing when the dev server has no connected app', async () => {
  const { outcome, port, reloads } = await reloadAgainst({
    peers: { result: {} },
    inspectorTargets: [],
  });
  assert.ok(outcome instanceof AppError);
  assert.equal(
    outcome.message,
    'No app is connected to this Metro server, so nothing was reloaded.',
  );
  assert.equal(outcome.details?.reason, 'metro_no_app_connected');
  assert.match(String(outcome.details?.hint), new RegExp(`open <app> --metro-port ${port}`));
  assert.equal(reloads, 0);
});

test('a reload with a connected peer is confirmed', async () => {
  const { outcome, reloads } = await reloadAgainst({ peers: { result: { 'socket#1': null } } });
  assert.equal((outcome as { reloaded?: boolean }).reloaded, true);
  assert.equal('unconfirmed' in (outcome as object), false);
  assert.equal(reloads, 1);
});

test.each<[string, ServerOptions]>([
  ['answers getpeers with an error', { peers: { error: 'TypeError' } }],
  ['does not answer getpeers', {}],
  ['refuses the message socket', { acceptMessageUpgrade: false }],
  ['lists a debuggable app that is no peer', { peers: { result: {} }, inspectorTargets: [app] }],
  ['has no peer and no inspector list', { peers: { result: {} } }],
])('a reload is sent but unconfirmed when the dev server %s', async (_case, options) => {
  const { outcome, reloads } = await reloadAgainst(options);
  assert.equal((outcome as { unconfirmed?: boolean }).unconfirmed, true);
  assert.equal(reloads, 1);
});

test('a JSON manifest from /reload is not a reload, so the message socket carries it', async () => {
  const { outcome, broadcasts } = await reloadAgainst(
    { peers: { result: { 'socket#1': null } } },
    '{"id":"manifest","launchAsset":{}}',
  );
  assert.equal((outcome as { transport?: string }).transport, 'message-socket');
  assert.equal(broadcasts, 1);
});
