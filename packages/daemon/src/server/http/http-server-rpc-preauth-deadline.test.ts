import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';

// The real deadline, scaled down: the daemon's own timer runs on real time.
vi.mock('@agent-device/contracts/daemon-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/contracts/daemon-http')>()),
  DAEMON_RPC_PREAUTH_TIMEOUT_MS: 200,
}));

test('an unauthenticated rpc caller that stalls its body is closed at the pre-auth deadline', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { createDaemonHttpServer } = await import('./http-server.ts');
  let handlerCalls = 0;
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => {
      handlerCalls += 1;
      return { ok: true, data: {} };
    },
    env: process.env,
    cwd: process.cwd(),
  });
  const port = await listenOnLoopback(server);
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const startedAt = Date.now();
    // No token header, so the token can only be in a body that never finishes.
    socket.write(
      'POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n' +
        'Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"',
    );
    await closed;
    assert.ok(Date.now() - startedAt < 5_000, 'the deadline, not a Node ceiling, closed it');
    assert.equal(handlerCalls, 0);
  } finally {
    socket.destroy();
    await closeLoopbackServer(server);
  }
});
