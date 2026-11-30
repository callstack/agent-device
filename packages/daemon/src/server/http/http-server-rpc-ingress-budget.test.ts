import http from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { closeLoopbackServer, skipWhenLoopbackUnavailable } from '@agent-device/test-kit';
import { postRpcCommand, startRpcServer } from '../__tests__/http-server-rpc.fixtures.ts';

test('unfinished unauthenticated RPC bodies do not block authenticated dispatch', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  let dispatched = 0;
  const { port, server } = await startRpcServer('budget-token', async () => {
    dispatched += 1;
    return { ok: true, data: {} };
  });
  const held: http.ClientRequest[] = [];
  let received = 0;
  let allReceived!: () => void;
  const ready = new Promise<void>((resolve) => {
    allReceived = resolve;
  });
  server.on('request', (req) => {
    if (req.url === '/rpc' && ++received === 32) allReceived();
  });
  try {
    for (let index = 0; index < 32; index += 1) {
      const request = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/rpc',
        headers: { 'content-type': 'application/json' },
      });
      request.on('error', () => {});
      request.flushHeaders();
      held.push(request);
    }
    await ready;
    const admitted = await postRpcCommand(port, 'budget-token', 'admitted');
    assert.equal(admitted.status, 200);
    assert.equal(dispatched, 1);
  } finally {
    for (const request of held) request.destroy();
    const afterDisconnect = await postRpcCommand(port, 'budget-token', 'after-disconnect');
    assert.equal(afterDisconnect.status, 200);
    await closeLoopbackServer(server);
  }
});
