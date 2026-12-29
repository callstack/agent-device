import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { AppError } from '@agent-device/kernel/errors';
import { closeLoopbackServer, listenOnLoopback } from '@agent-device/test-kit';
import { reloadMetro } from './client-metro.ts';

function decodeMaskedTextFrame(frame: Buffer): string | null {
  if (frame.length < 6) return null;
  const opcode = frame[0]! & 0x0f;
  if (opcode !== 0x1) return null;
  const length = frame[1]! & 0x7f;
  if (length > 125 || frame.length < 6 + length) return null;
  const mask = frame.subarray(2, 6);
  const payload = Buffer.from(frame.subarray(6, 6 + length));
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = payload[i]! ^ mask[i % 4]!;
  }
  return payload.toString('utf8');
}

function createSlowReloadServer(options: { acceptMessageUpgrade: boolean }) {
  const upgradePaths: string[] = [];
  const receivedMessages: string[] = [];
  const upgradedSockets = new Set<Duplex>();

  const server = createServer((req, res) => {
    if (req.url === '/reload') {
      // Simulate an Expo server rendering /reload as a slow web page past the client timeout.
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  server.on('upgrade', (req, socket) => {
    upgradePaths.push(req.url ?? '');
    if (!options.acceptMessageUpgrade || req.url !== '/message') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    upgradedSockets.add(socket);
    socket.on('close', () => upgradedSockets.delete(socket));
    const key = req.headers['sec-websocket-key'] ?? '';
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (frame: Buffer) => {
      const text = decodeMaskedTextFrame(frame);
      if (text) receivedMessages.push(text);
    });
  });

  const close = async (): Promise<void> => {
    for (const socket of upgradedSockets) {
      socket.destroy();
    }
    await closeLoopbackServer(server);
  };

  return { server, upgradePaths, receivedMessages, close };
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
    });
    assert.deepEqual(upgradePaths, ['/message']);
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
    assert.deepEqual(upgradePaths, ['/message']);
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
    assert.equal(webSocketAttempts, 0);
    assert.ok(Date.now() - startedAt < 1_000);
  } finally {
    vi.unstubAllGlobals();
  }
});
