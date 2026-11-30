import http from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { closeLoopbackServer, skipWhenLoopbackUnavailable } from '@agent-device/test-kit';
import { postRpcCommand, startRpcServer } from '../__tests__/http-server-rpc.fixtures.ts';

test('unfinished RPC bodies exhaust a bounded ingress budget without dispatch', async (t) => {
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
    const refused = await postRpcCommand(port, 'budget-token', 'overflow');
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error?.data?.details?.reason, 'RPC_BODY_CAPACITY_EXCEEDED');
    assert.equal(dispatched, 0);
  } finally {
    for (const request of held) request.destroy();
    await closeLoopbackServer(server);
  }
});
