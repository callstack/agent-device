import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { createDaemonHttpServer } from './http-server.ts';
import { postRpcCommand, startRpcServer } from '../__tests__/http-server-rpc.fixtures.ts';

test('preauthorization body deadline answers with a typed reason before dispatch', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  let dispatched = 0;
  const { port, server } = await startRpcServer('budget-token', async () => {
    dispatched += 1;
    return { ok: true, data: {} };
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const reached = new Promise<void>((resolve) => server.once('request', () => resolve()));
  let request!: http.ClientRequest;
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    request = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/rpc',
      headers: { 'content-type': 'application/json' },
    });
    request.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    request.on('error', reject);
    request.flushHeaders();
  });
  try {
    await reached;
    await vi.advanceTimersByTimeAsync(5_000);
    const answered = await response;
    const body = JSON.parse(answered.body) as {
      error?: { data?: { details?: { reason?: string; dispatched?: string } } };
    };
    assert.equal(answered.status, 408);
    assert.equal(body.error?.data?.details?.reason, 'RPC_PREAUTH_DEADLINE_EXCEEDED');
    assert.equal(body.error?.data?.details?.dispatched, 'no');
    assert.equal(dispatched, 0);
  } finally {
    vi.useRealTimers();
    request.destroy();
    await closeLoopbackServer(server);
  }
});

test('authentication timeout preserves the completed RPC request id', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const root = mkdtempForTestSync('rpc-preauth-id-');
  const hookPath = path.join(root, 'auth-hook.mjs');
  fs.writeFileSync(
    hookPath,
    'export default function authHook() { return new Promise(() => {}); }\n',
  );
  const server = await createDaemonHttpServer({
    token: 'budget-token',
    env: { ...process.env, AGENT_DEVICE_HTTP_AUTH_HOOK: hookPath },
    cwd: process.cwd(),
    handleRequest: async () => ({ ok: true, data: {} }),
  });
  const port = await listenOnLoopback(server);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const bodyReceived = new Promise<void>((resolve) => {
    server.once('request', (req) => req.once('end', resolve));
  });
  try {
    const response = postRpcCommand(port, 'budget-token', 'known-request');
    await bodyReceived;
    await vi.advanceTimersByTimeAsync(5_000);
    const answered = await response;
    assert.equal(answered.status, 408);
    assert.equal(answered.body.id, 'known-request');
    assert.equal(answered.body.error?.data?.details?.reason, 'RPC_PREAUTH_DEADLINE_EXCEEDED');
    assert.equal(answered.body.error?.data?.details?.dispatched, 'no');
    assert.equal(answered.body.error?.data?.retriable, true);
  } finally {
    vi.useRealTimers();
    await closeLoopbackServer(server);
  }
});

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
    for (const request of held) request.destroy();
    const afterDisconnect = await postRpcCommand(port, 'budget-token', 'after-disconnect');
    assert.equal(afterDisconnect.status, 200);
  } finally {
    for (const request of held) request.destroy();
    await closeLoopbackServer(server);
  }
});
