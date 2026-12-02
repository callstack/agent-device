import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';
import { createDaemonProxyServer } from '@agent-device/proxy';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { createDaemonHttpServer } from './http-server.ts';
import {
  postRpcCommand,
  startRpcServer,
  type RpcErrorBody,
} from '../__tests__/http-server-rpc.fixtures.ts';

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

test.for([
  ['proxy', 'PROXY_RPC_PREAUTH_DEADLINE_EXCEEDED', 0],
  ['daemon', 'RPC_PREAUTH_DEADLINE_EXCEEDED', 1],
] as const)(
  'the %s auth deadline answers through the proxy and allows a fresh call',
  async ([origin, reason, expectedDaemonCalls], t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const root = mkdtempForTestSync('rpc-preauth-id-');
    const hookPath = path.join(root, 'auth-hook.mjs');
    fs.writeFileSync(
      hookPath,
      `const entered = Promise.withResolvers();
const held = Promise.withResolvers();
export const authEntered = entered.promise;
export const releaseAuth = () => held.resolve({ tenantId: 'budget-tenant' });
export function holdAuth() {
  entered.resolve();
  return held.promise;
}
export default function authHook({ rpcRequest }) {
  return rpcRequest.id === 'daemon-timeout' ? holdAuth() : { tenantId: 'budget-tenant' };
}
`,
    );
    const auth = (await import(pathToFileURL(hookPath).href)) as {
      authEntered: Promise<void>;
      holdAuth: () => Promise<{ tenantId: string }>;
      releaseAuth: () => void;
    };
    let daemonCalls = 0;
    let dispatched = 0;
    const daemon = await createDaemonHttpServer({
      token: 'budget-token',
      env: { AGENT_DEVICE_HTTP_AUTH_HOOK: hookPath },
      cwd: process.cwd(),
      handleRequest: async () => {
        dispatched += 1;
        return { ok: true, data: { reached: 'daemon-handler' } };
      },
    });
    t.onTestFinished(() => closeLoopbackServer(daemon));
    daemon.on('request', () => {
      daemonCalls += 1;
    });
    const daemonPort = await listenOnLoopback(daemon);
    const proxy = createDaemonProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${daemonPort}`,
      upstreamToken: 'budget-token',
      authenticate: (request) =>
        request.headers.get('x-request-id') === 'proxy-timeout'
          ? auth.holdAuth()
          : { tenantId: 'budget-tenant' },
    });
    t.onTestFinished(() => closeLoopbackServer(proxy));
    const proxyPort = await listenOnLoopback(proxy);
    const post = (id: string) =>
      fetch(`http://127.0.0.1:${proxyPort}/agent-device/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-id': id },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'agent_device.command',
          params: { command: 'session_list' },
        }),
        signal: AbortSignal.timeout(2_000),
      });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.onTestFinished(() => {
      vi.useRealTimers();
      auth.releaseAuth();
    });
    const id = `${origin}-timeout`;
    const pending = post(id);
    await Promise.race([
      auth.authEntered,
      pending.then((response) =>
        assert.fail(`HTTP ${response.status} before entering ${origin} auth`),
      ),
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    const response = await pending;
    assert.equal(response.status, 408);
    const body = (await response.json()) as RpcErrorBody;
    assert.equal(body.id, id);
    assert.equal(body.error?.data?.details?.reason, reason);
    assert.equal(body.error?.data?.details?.dispatched, 'no');
    assert.equal(body.error?.data?.retriable, true);
    assert.equal(daemonCalls, expectedDaemonCalls);
    assert.equal(dispatched, 0);

    vi.useRealTimers();
    auth.releaseAuth();
    const fresh = await post(`${origin}-fresh`);
    assert.equal(fresh.status, 200);
    assert.deepEqual(await fresh.json(), {
      jsonrpc: '2.0',
      id: `${origin}-fresh`,
      result: { ok: true, data: { reached: 'daemon-handler' } },
    });
    assert.equal(daemonCalls, expectedDaemonCalls + 1);
    assert.equal(dispatched, 1);
  },
);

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

test('preauth capacity accepts duplicate unadmitted IDs, refuses the next caller and releases on disconnect', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const root = mkdtempForTestSync('rpc-preauth-capacity-');
  const hookPath = path.join(root, 'hook.mjs');
  fs.writeFileSync(
    hookPath,
    `
const admitted = Promise.withResolvers();
const ended = Promise.withResolvers();
let count = 0;
let aborted = 0;
export const entered = admitted.promise;
export const allAborted = ended.promise;
export default ({ rpcRequest, signal }) => {
  if (!String(rpcRequest.id).startsWith('stall-')) return { tenantId: 'budget-tenant' };
  count++;
  if (count === 128) admitted.resolve();
  signal.addEventListener('abort', () => { if (++aborted === 128) ended.resolve(); }, { once: true });
  return new Promise(() => {});
};`,
  );
  const hook = (await import(pathToFileURL(hookPath).href)) as {
    entered: Promise<void>;
    allAborted: Promise<void>;
  };
  let dispatched = 0;
  const server = await createDaemonHttpServer({
    token: 'budget-token',
    cwd: root,
    env: { ...process.env, AGENT_DEVICE_HTTP_AUTH_HOOK: hookPath },
    handleRequest: async () => {
      dispatched++;
      return { ok: true };
    },
  });
  const port = await listenOnLoopback(server);
  const controllers = Array.from({ length: 128 }, () => new AbortController());
  const pending = controllers.map((controller, index) =>
    fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { authorization: 'Bearer budget-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `stall-${index}`,
        method: 'agent_device.command',
        params: { command: 'session_list', meta: { requestId: 'shared-unadmitted-id' } },
      }),
      signal: controller.signal,
    }).catch(() => undefined),
  );
  try {
    await hook.entered;
    const refused = await postRpcCommand(port, 'budget-token', 'capacity');
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error?.data?.details?.reason, 'RPC_PREAUTH_CAPACITY_EXCEEDED');
    assert.equal(dispatched, 0);
    controllers.forEach((controller) => controller.abort());
    await hook.allAborted;
    assert.equal((await postRpcCommand(port, 'budget-token', 'fresh')).status, 200);
    assert.equal(dispatched, 1);
  } finally {
    controllers.forEach((controller) => controller.abort());
    await Promise.all(pending);
    await closeLoopbackServer(server);
  }
});
