// #5640: the embedder re-resolves the forward target before the proxy forwards a request, and the
// proxy rebinds endpoint and token together, because a replacement daemon carries a new token.
// `/health` never re-resolves: a public probe must not start or take over a daemon. A forward that
// reached the upstream keeps its own failure: nothing here claims a command did not run.
import http from 'node:http';
import { expect, onTestFinished, test, vi } from 'vitest';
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
  overrides: Pick<DaemonProxyOptions, 'upstreamFetch' | 'upstreamResolve'>,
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

  const next = await proxy.handle(rpcRequest());
  expect(next.status).toBe(200);
  expect(resolveCalls).toBe(2);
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
  onTestFinished(() => {
    daemon.close();
  });

  const proxy = createDaemonProxy(
    optionsWith({ upstreamResolve: async () => ({ baseUrl: origin, token: FIRST.token }) }),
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

test('concurrent forwards share one resolution and health follows the replacement', async () => {
  const gate = Promise.withResolvers<typeof SECOND>();
  const resolve = vi.fn(() => gate.promise);
  const seen: string[] = [];
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamResolve: resolve,
      upstreamFetch: async (request) => {
        seen.push(request.url);
        expect(request.headers.get('authorization')).toBe(
          request.method === 'GET' ? null : 'Bearer daemon-secret-2',
        );
        return Response.json({ ok: true });
      },
    }),
  );
  const forwards = [proxy.handle(rpcRequest()), proxy.handle(rpcRequest())];
  await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
  gate.resolve(SECOND);
  expect((await Promise.all(forwards)).map((r) => r.status)).toEqual([200, 200]);
  expect(await (await proxy.handle(healthRequest())).json()).toMatchObject({
    upstream: { ok: true },
  });
  expect(resolve).toHaveBeenCalledOnce();
  expect(seen).toEqual(['rpc', 'rpc', 'health'].map((route) => SECOND.baseUrl + '/' + route));
});

test('a replacement must pass credential admission before binding', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
  onTestFinished(() => {
    fetch.mockRestore();
  });
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamResolve: async () => ({ ...SECOND, baseUrl: 'http://upstream.example.test' }),
    }),
  );
  expect((await proxy.handle(rpcRequest())).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  await proxy.handle(healthRequest());
  expect(fetch.mock.calls[0]?.[0]).toMatchObject({ url: FIRST.baseUrl + '/health' });
});

test('a direct upload forwards its body once to the resolved target', async () => {
  const seen: string[] = [];
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamResolve: async () => SECOND,
      upstreamFetch: async (request) => {
        seen.push(request.url, await request.text());
        return new Response(null, { status: 204 });
      },
    }),
  );
  const response = await proxy.handle(
    new Request(PROXY_ORIGIN + '/agent-device/upload/direct/abc', {
      method: 'PUT',
      headers: { authorization: 'Bearer client-secret' },
      body: 'payload',
    }),
  );
  expect(response.status).toBe(204);
  expect(seen).toEqual([SECOND.baseUrl + '/upload/direct/abc', 'payload']);
});

test('initial upstream URLs reject userinfo at construction', () => {
  expect(() =>
    createDaemonProxy({
      ...optionsWith({}),
      upstreamBaseUrl: 'https://user@example.test',
    }),
  ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGS' }));
});

test('a replacement URL with a password is refused without disclosing it or replacing the target', async () => {
  const seen: string[] = [];
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamResolve: async () => ({ ...SECOND, baseUrl: 'https://:private-marker@example.test' }),
      upstreamFetch: async (request) => {
        seen.push(request.url);
        return Response.json({ ok: true });
      },
    }),
  );
  const response = await proxy.handle(rpcRequest());
  expect(response.status).toBe(400);
  const payload = await response.json();
  expect(payload).toMatchObject({
    error: { data: { code: 'INVALID_ARGS', message: 'Invalid upstreamResolve.baseUrl' } },
  });
  expect(JSON.stringify(payload)).not.toContain('private-marker');
  await proxy.handle(healthRequest());
  expect(seen).toEqual([FIRST.baseUrl + '/health']);
});

test('managed health distinguishes an idle daemon from a canceled probe', async () => {
  const proxy = createDaemonProxy(
    optionsWith({
      upstreamResolve: async () => SECOND,
      upstreamFetch: refusedConnect,
    }),
  );
  const idle = await proxy.handle(healthRequest());
  expect(await idle.json()).toMatchObject({ upstream: { ok: false, status: 502 } });
  const controller = new AbortController();
  const canceled = proxy.handle(new Request(healthRequest(), { signal: controller.signal }));
  controller.abort();
  expect((await canceled).status).toBe(500);

  const timer = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
  onTestFinished(() => timeout.mockRestore());
  const expired = proxy.handle(healthRequest());
  timer.abort();
  expect((await expired).status).toBe(500);
});

test('an expired public health probe neither resolves nor contacts the old listener', async () => {
  const resolve = vi.fn(async () => SECOND);
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const proxy = createDaemonProxy({
    ...optionsWith({ upstreamFetch: fetch, upstreamResolve: resolve }),
    upstreamIsCurrent: async () => false,
  });
  const answer = await proxy.handle(healthRequest());
  expect(await answer.json()).toMatchObject({ upstream: { ok: false, status: 502 } });
  expect(resolve).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
