import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AppError } from '@agent-device/kernel/errors';
import { closeLoopbackServer, listenOnLoopback } from '@agent-device/test-kit';
import { reloadMetro } from './client-metro.ts';
import { createMetroReloadTestServer } from './metro-reload-server.fixtures.ts';

function createSlowReloadServer(options: { acceptMessageUpgrade: boolean }) {
  return createMetroReloadTestServer({
    acceptMessageUpgrade: options.acceptMessageUpgrade,
    onReload: () => {
      // Simulate an Expo server rendering /reload as a slow web page past the client timeout.
    },
  });
}

test('reloadMetro falls back to /message websocket when /reload times out', async () => {
  const { server, upgradePaths, receivedMessages, close } = createSlowReloadServer({
    acceptMessageUpgrade: true,
  });
  const port = await listenOnLoopback(server);

  try {
    const result = await reloadMetro({
      metroHost: '127.0.0.1',
      metroPort: port,
      timeoutMs: 1_000,
    });

    assert.deepEqual(result, {
      reloaded: true,
      reloadUrl: `ws://127.0.0.1:${port}/message`,
      status: 0,
      body: '',
      transport: 'message-socket',
      unconfirmed: true,
    });
    assert.deepEqual(upgradePaths, ['/message', '/message']);
    assert.deepEqual(
      receivedMessages.map((message) => JSON.parse(message)),
      [{ version: 2, method: 'reload' }],
    );
  } finally {
    await close();
  }
});

test('reloadMetro names the /reload timeout when /reload times out and /message fails', async () => {
  const { server, upgradePaths, close } = createSlowReloadServer({
    acceptMessageUpgrade: false,
  });
  const port = await listenOnLoopback(server);
  const reloadUrl = `http://127.0.0.1:${port}/reload`;
  const messageSocketUrl = `ws://127.0.0.1:${port}/message`;

  try {
    await assert.rejects(
      () =>
        reloadMetro({
          metroHost: '127.0.0.1',
          metroPort: port,
          timeoutMs: 1_000,
        }),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'COMMAND_FAILED');
        assert.match(error.message, /timed out/i);
        assert.ok(error.message.includes(reloadUrl));
        assert.ok(error.message.includes('1000ms'));
        assert.equal(error.details?.reloadUrl, reloadUrl);
        assert.equal(error.details?.messageSocketUrl, messageSocketUrl);
        assert.equal(typeof error.details?.hint, 'string');
        assert.ok(error.cause instanceof AppError);
        return true;
      },
    );
    assert.deepEqual(upgradePaths, ['/message', '/message']);
  } finally {
    await close();
  }
});

test('reloadMetro does not fall back to /message on a refused connection', async () => {
  const server = createServer();
  const closedPort = await listenOnLoopback(server);
  await closeLoopbackServer(server);

  const OriginalWebSocket = globalThis.WebSocket;
  let webSocketAttempts = 0;
  vi.stubGlobal(
    'WebSocket',
    class TrackedWebSocket extends OriginalWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        webSocketAttempts += 1;
        super(url, protocols);
      }
    },
  );

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () =>
        reloadMetro({
          metroHost: '127.0.0.1',
          metroPort: closedPort,
          timeoutMs: 2_000,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error instanceof AppError, false);
        return true;
      },
    );
    // The one attempt asks for connected apps; the reload itself never uses the socket.
    assert.equal(webSocketAttempts, 1);
    assert.ok(Date.now() - startedAt < 1_000);
  } finally {
    vi.unstubAllGlobals();
  }
});
