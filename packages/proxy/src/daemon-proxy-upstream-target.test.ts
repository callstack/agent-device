// #5640: the embedder re-resolves the forward target before the proxy forwards a request, and the
// proxy rebinds endpoint and token together, because a replacement daemon carries a new token.
// `/health` never re-resolves: a public probe must not start or take over a daemon. A forward that
// reached the upstream keeps its own failure: nothing here claims a command did not run.
import http from 'node:http';
import { expect, onTestFinished, test } from 'vitest';
import {
  createDaemonProxy,
  type DaemonProxyOptions,
  type DaemonProxyUpstreamFetch,
} from './daemon-proxy.ts';

const PROXY_ORIGIN = 'https://gateway.example.test';
const FIRST = { baseUrl: 'http://127.0.0.1:4310', token: 'daemon-secret' };
const SECOND = { baseUrl: 'http://127.0.0.1:4311', token: 'daemon-secret-2' };

/** The upstream the default transport would reach: a refused connect, as an exited daemon is. */
const refusedConnect: DaemonProxyUpstreamFetch = async () => {
  throw Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4310'), {
      code: 'ECONNREFUSED',
    }),
  });
};

function rpcRequest(): Request {
  return new Request(`${PROXY_ORIGIN}/agent-device/rpc`, {
    method: 'POST',
    headers: { authorization: 'Bearer client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'agent_device.command',
      params: { command: 'devices' },
    }),
  });
}

function healthRequest(): Request {
  return new Request(`${PROXY_ORIGIN}/agent-device/health`);
}

function optionsWith(
  overrides: Partial<DaemonProxyOptions> & { upstreamFetch?: DaemonProxyUpstreamFetch },
): DaemonProxyOptions {
  return {
    upstreamBaseUrl: FIRST.baseUrl,
    upstreamToken: FIRST.token,
    clientToken: 'client-secret',
    ...overrides,
  };
}

test('the resolved target rebinds the forward endpoint and token together', async () => {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamFetch: (async (request: Request) => {
        seen.push({ url: request.url, authorization: request.headers.get('authorization') });
        return await refusedConnect(request);
      }) satisfies DaemonProxyUpstreamFetch,
      // The embedder's resolver answers every forward with the replacement daemon.
      upstreamResolve: async () => SECOND,
    }),
  );

  // Every forward rides the resolved target: endpoint and token together, from the first one.
  const refused = await proxy.handle(rpcRequest());
  expect(refused.status).toBe(500);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toEqual({
    url: `${SECOND.baseUrl}/rpc`,
    authorization: 'Bearer daemon-secret-2',
  });
});

test('the resolver runs before every forward and never for health', async () => {
  let resolveCalls = 0;
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamFetch: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { ok: true } }),
      upstreamResolve: async () => {
        resolveCalls += 1;
        return FIRST;
      },
    }),
  );

  const health = await proxy.handle(healthRequest());
  expect(health.status).toBe(200);
  expect(resolveCalls).toBe(0);

  const forwarded = await proxy.handle(rpcRequest());
  expect(forwarded.status).toBe(200);
  expect(resolveCalls).toBe(1);
});

test('a failed resolve answers the resolve failure and forwards nothing', async () => {
  const seen: Request[] = [];
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamFetch: (async (request: Request) => {
        seen.push(request);
        return Response.json({ jsonrpc: '2.0', id: 1, result: { ok: true } });
      }) satisfies DaemonProxyUpstreamFetch,
      upstreamResolve: async () => {
        throw new Error('daemon start failed');
      },
    }),
  );

  const response = await proxy.handle(rpcRequest());
  expect(response.status).toBe(500);
  expect(JSON.stringify(await response.json())).toContain('daemon start failed');
  expect(seen).toHaveLength(0);
});

test('an unauthenticated request never reaches the resolver', async () => {
  let resolveCalls = 0;
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamFetch: async () => Response.json({ ok: true }),
      upstreamResolve: async () => {
        resolveCalls += 1;
        return FIRST;
      },
    }),
  );

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'agent_device.command',
        params: { command: 'devices' },
      }),
    }),
  );
  expect(response.status).toBe(401);
  expect(resolveCalls).toBe(0);
});

test('an upstream that took the command and closed before headers stays one execution with no dispatch claim', async () => {
  let executions = 0;
  const daemon = http.createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      executions += 1;
      // The daemon ran the command, then the connection closed before any response headers.
      res.destroy();
    });
  });
  const origin = await new Promise<string>((resolve) => {
    daemon.listen(0, '127.0.0.1', () => {
      const address = daemon.address();
      if (address && typeof address !== 'string') resolve(`http://127.0.0.1:${address.port}`);
    });
  });
  onTestFinished(() => daemon.close());

  const proxy = createDaemonProxy(
    optionsWith({ upstreamBaseUrl: origin, upstreamToken: FIRST.token }),
  );

  const response = await proxy.handle(rpcRequest());
  expect(response.status).toBe(500);
  const text = JSON.stringify(await response.json());
  // The command ran exactly once: the proxy never replayed it, and no answer claims it did not
  // run. A socket that closed before an answer is ambiguous, and stays ambiguous.
  expect(executions).toBe(1);
  expect(text).not.toContain('dispatched');
  expect(text).not.toContain('proxy_upstream_unavailable');
});
