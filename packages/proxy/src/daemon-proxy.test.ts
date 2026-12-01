import { expect, test, vi } from 'vitest';
import { buildDaemonHttpAuthHeaders } from '@agent-device/contracts/daemon-http';
import { AppError } from '@agent-device/kernel/errors';
import {
  createDaemonProxy,
  type DaemonProxyAuthenticatedClient,
  type DaemonProxyUpstreamFetch,
} from './daemon-proxy.ts';

const PROXY_ORIGIN = 'https://gateway.example.test';

function recordingUpstream(respond: (request: Request) => Response | Promise<Response>): {
  fetch: DaemonProxyUpstreamFetch;
  requests: Request[];
} {
  const requests: Request[] = [];
  return {
    requests,
    fetch: async (request) => {
      requests.push(request);
      return await respond(request);
    },
  };
}

function proxyWith(upstreamFetch: DaemonProxyUpstreamFetch, maxRpcBodyBytes?: number) {
  return createDaemonProxy({
    upstreamBaseUrl: 'http://daemon.internal:4310',
    upstreamToken: 'daemon-secret',
    clientToken: 'client-secret',
    upstreamFetch,
    ...(maxRpcBodyBytes !== undefined ? { maxRpcBodyBytes } : {}),
  });
}

function rpcRequest(body: unknown, init: RequestInit = {}): Request {
  return new Request(`${PROXY_ORIGIN}/agent-device/rpc`, {
    method: 'POST',
    headers: { authorization: 'Bearer client-secret', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });
}

test('rpc reaches the daemon through the supplied upstream transport with the daemon token', async () => {
  const upstream = recordingUpstream(async (request) =>
    Response.json({ jsonrpc: '2.0', id: 1, echo: await request.json() }),
  );
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id: 1, method: 'agent-device.command', params: { token: 'x' } }),
  );

  expect(response.status).toBe(200);
  const [forwarded] = upstream.requests;
  expect(forwarded?.url).toBe('http://daemon.internal:4310/rpc');
  expect(forwarded?.headers.get('authorization')).toBe('Bearer daemon-secret');
  const payload = (await response.json()) as { echo: { params: { token: string } } };
  expect(payload.echo.params.token).toBe('daemon-secret');
});

test('a request without the client token never reaches the upstream transport', async () => {
  const upstream = recordingUpstream(() => Response.json({}));
  const proxy = proxyWith(upstream.fetch);
  const id = 'x'.repeat(129);

  const response = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id, method: 'agent-device.command' }, { headers: {} }),
  );

  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ id });
  expect(upstream.requests).toHaveLength(0);
});

test.each([
  { upstreamTimeoutMs: undefined, timeouts: [] },
  { upstreamTimeoutMs: 1234, timeouts: [[1234]] },
])(
  'an rpc exchange with upstreamTimeoutMs $upstreamTimeoutMs gets timeouts $timeouts',
  async ({ upstreamTimeoutMs, timeouts }) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const proxy = createDaemonProxy({
        upstreamBaseUrl: 'http://daemon.internal:4310',
        upstreamToken: 'daemon-secret',
        clientToken: 'client-secret',
        upstreamFetch: async () => Response.json({ jsonrpc: '2.0', id: 4, result: {} }),
        ...(upstreamTimeoutMs === undefined ? {} : { upstreamTimeoutMs }),
      });
      const response = await proxy.handle(
        rpcRequest({ jsonrpc: '2.0', id: 4, method: 'agent-device.command', params: {} }),
      );
      expect(response.status).toBe(200);
      expect(timeout.mock.calls).toEqual(timeouts);
    } finally {
      timeout.mockRestore();
    }
  },
);

test('upload tickets point at the origin the client used, not the daemon', async () => {
  const upstream = recordingUpstream(() =>
    Response.json({
      ok: true,
      uploadId: 'abc',
      upload: { url: 'http://127.0.0.1:4310/upload/direct/abc?part=1', headers: {} },
    }),
  );
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );

  const payload = (await response.json()) as {
    upload: { url: string; headers: Record<string, string> };
  };
  expect(payload.upload.url).toBe(`${PROXY_ORIGIN}/agent-device/upload/direct/abc?part=1`);
  expect(payload.upload.headers.authorization).toBe('Bearer client-secret');
});

test('a partial upload chunk answer keeps the resume offset headers', async () => {
  const upstream = recordingUpstream(
    () =>
      new Response(null, {
        status: 308,
        headers: { range: 'bytes=0-1023', 'x-upload-offset': '1024' },
      }),
  );
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/upload/direct/abc`, {
      method: 'PUT',
      headers: { authorization: 'Bearer client-secret', 'content-range': 'bytes 0-2047/4096' },
      body: 'x'.repeat(2048),
      duplex: 'half',
    } as RequestInit),
  );

  expect(response.status).toBe(308);
  expect(response.headers.get('range')).toBe('bytes=0-1023');
  expect(response.headers.get('x-upload-offset')).toBe('1024');
});

test('an artifact download keeps the upstream content-length', async () => {
  const upstream = recordingUpstream(
    () =>
      new Response('artifact-bytes', {
        headers: { 'content-type': 'application/zip', 'content-length': '14' },
      }),
  );
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/artifacts/art-1`, {
      headers: { authorization: 'Bearer client-secret' },
    }),
  );

  expect(response.headers.get('content-length')).toBe('14');
  expect(await response.text()).toBe('artifact-bytes');
});

test('a rewritten upload ticket drops the upstream content-length', async () => {
  const upstreamBody = JSON.stringify({
    ok: true,
    uploadId: 'abc',
    upload: { url: 'http://127.0.0.1:4310/upload/direct/abc', headers: {} },
  });
  const upstream = recordingUpstream(
    () =>
      new Response(upstreamBody, {
        headers: {
          'content-type': 'application/json',
          'content-length': String(upstreamBody.length),
        },
      }),
  );
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );

  expect(response.headers.get('content-length')).toBeNull();
});

test('an oversized rpc body resolves with a 400 instead of rejecting', async () => {
  const upstream = recordingUpstream(() => Response.json({}));
  const proxy = proxyWith(upstream.fetch, 16);

  const response = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id: 3, method: 'agent-device.command', padding: 'x'.repeat(64) }),
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    id: null,
    error: { data: { code: 'INVALID_ARGS', message: 'Proxy request body is too large.' } },
  });
  expect(upstream.requests).toHaveLength(0);
});

test('a stalled body cancellation does not delay a size refusal', async () => {
  const proxy = proxyWith(async () => Response.json({ ok: true }), 16);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(17));
    },
    cancel() {
      return new Promise<void>(() => {});
    },
  });
  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/rpc`, {
      method: 'POST',
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }),
  );
  expect(response.status).toBe(400);
});

test('unread unauthenticated RPC bodies do not block an authenticated caller', async () => {
  const upstream = recordingUpstream(() => Response.json({ ok: true }));
  const proxy = proxyWith(upstream.fetch);
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const pending = Array.from({ length: 32 }, () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodies.push(controller);
      },
    });
    return proxy.handle(
      new Request(`${PROXY_ORIGIN}/agent-device/rpc`, {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' }),
    );
  });

  const admitted = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id: 34, method: 'agent-device.command' }),
  );
  expect(admitted.status).toBe(200);
  expect(upstream.requests).toHaveLength(1);

  for (const body of bodies) body.close();
  await Promise.all(pending);
});

test('aborting an unread RPC body does not affect another caller', async () => {
  const upstream = recordingUpstream(() => Response.json({ ok: true }));
  const proxy = proxyWith(upstream.fetch);
  const controllers = Array.from({ length: 32 }, () => new AbortController());
  const pending = controllers.map((controller) =>
    proxy.handle(
      new Request(`${PROXY_ORIGIN}/agent-device/rpc`, {
        method: 'POST',
        signal: controller.signal,
        body: new ReadableStream<Uint8Array>({}),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' }),
    ),
  );
  const first = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id: 33, method: 'agent-device.command' }),
  );
  expect(first.status).toBe(200);

  controllers[0]!.abort();
  await pending[0];
  const admitted = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id: 34, method: 'agent-device.command' }),
  );
  expect(admitted.status).toBe(200);
  for (const controller of controllers.slice(1)) controller.abort();
  await Promise.all(pending);
});

test('an rpc whose upstream exchange fails answers a JSON-RPC error that keeps code and message', async () => {
  const proxy = proxyWith(async () => {
    throw new AppError('COMMAND_FAILED', 'Daemon is unreachable', { reason: 'upstream_down' });
  });

  const response = await proxy.handle(
    rpcRequest({ jsonrpc: '2.0', id: 9, method: 'agent-device.command', params: {} }),
  );

  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    jsonrpc: '2.0',
    id: 9,
    error: {
      code: -32000,
      message: 'Daemon is unreachable',
      data: {
        code: 'COMMAND_FAILED',
        message: 'Daemon is unreachable',
        details: { reason: 'upstream_down' },
      },
    },
  });
});

test.each([
  { body: '{not json', code: -32700 },
  { body: 'null', code: -32600 },
  { body: '[1]', code: -32600 },
])('an rpc body $body is refused with $code before the daemon', async ({ body, code }) => {
  const upstream = recordingUpstream(() => Response.json({}));
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(rpcRequest(undefined, { body }));

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code } });
  expect(upstream.requests).toHaveLength(0);
});

test('an unsupported route answers a bare 404 without reaching the daemon', async () => {
  const upstream = recordingUpstream(() => Response.json({}));
  const proxy = proxyWith(upstream.fetch);

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/admin/leases/lease-1`, {
      headers: { authorization: 'Bearer client-secret' },
    }),
  );

  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toBeNull();
  expect(upstream.requests).toHaveLength(0);
});

function proxyAuthenticatingWith(upstreamFetch: DaemonProxyUpstreamFetch) {
  const seen: Request[] = [];
  const proxy = createDaemonProxy({
    upstreamBaseUrl: 'http://daemon.internal:4310',
    upstreamToken: 'daemon-secret',
    upstreamFetch,
    authenticate: async (request) => {
      seen.push(request);
      const token = request.headers.get('authorization');
      if (token === 'Bearer alice-key') return { tenantId: 'alice' };
      if (token === 'Bearer bob-key') return { tenantId: 'bob' };
      return null;
    },
  });
  return { proxy, seen };
}

function forwardedParams(request: Request | undefined): Promise<Record<string, unknown>> {
  return request!.json().then((body) => (body as { params: Record<string, unknown> }).params);
}

test('authenticate refuses a caller it returns null for with the unauthorized rpc envelope', async () => {
  const upstream = recordingUpstream(() => Response.json({}));
  const { proxy } = proxyAuthenticatingWith(upstream.fetch);

  const response = await proxy.handle(
    rpcRequest(
      { jsonrpc: '2.0', id: 9, method: 'agent-device.command' },
      {
        headers: { authorization: 'Bearer client-secret' },
      },
    ),
  );

  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({
    id: 9,
    error: { code: -32001, data: { code: 'UNAUTHORIZED' } },
  });
  expect(upstream.requests).toHaveLength(0);
});

test('authenticate sees the rpc body and its tenant overwrites the tenant a command declares', async () => {
  const upstream = recordingUpstream(() => Response.json({ jsonrpc: '2.0', id: 1, result: {} }));
  const { proxy, seen } = proxyAuthenticatingWith(upstream.fetch);

  const response = await proxy.handle(
    rpcRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'agent-device.command',
        params: {
          command: 'devices',
          flags: { tenant: 'bob', sessionIsolation: 'none' },
          meta: { tenantId: 'bob', sessionIsolation: 'none', requestId: 'r1' },
        },
      },
      { headers: { authorization: 'Bearer alice-key' } },
    ),
  );

  expect(response.status).toBe(200);
  expect((await forwardedParams(seen[0])).command).toBe('devices');
  const params = await forwardedParams(upstream.requests[0]);
  expect(params.meta).toEqual({ tenantId: 'alice', sessionIsolation: 'tenant', requestId: 'r1' });
  expect(params.flags).toEqual({ tenant: 'alice', sessionIsolation: 'tenant' });
  expect(params.token).toBe('daemon-secret');
});

test('authenticate tenant overwrites the tenant a lease call declares', async () => {
  const upstream = recordingUpstream(() => Response.json({ jsonrpc: '2.0', id: 1, result: {} }));
  const { proxy } = proxyAuthenticatingWith(upstream.fetch);

  await proxy.handle(
    rpcRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'agent_device.lease.allocate',
        params: { tenantId: 'bob', runId: 'run-1' },
      },
      { headers: { authorization: 'Bearer alice-key' } },
    ),
  );

  expect((await forwardedParams(upstream.requests[0])).tenantId).toBe('alice');
});

test('authenticate tenant replaces the tenant header a client sends on artifact routes', async () => {
  const upstream = recordingUpstream(() => Response.json({ artifacts: [] }));
  const { proxy } = proxyAuthenticatingWith(upstream.fetch);

  await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/artifacts`, {
      headers: { authorization: 'Bearer alice-key', 'x-agent-device-tenant': 'bob' },
    }),
  );

  expect(upstream.requests[0]?.headers.get('x-agent-device-tenant')).toBe('alice');
});

const DAEMON_TOKEN = 'daemon-secret';

/** Answers a preflight with a ticket carrying daemon credentials under several header names. */
function daemonTicketUpstream() {
  return recordingUpstream((request) =>
    new URL(request.url).pathname.endsWith('/upload/preflight')
      ? Response.json({
          ok: true,
          uploadId: 'abc',
          upload: {
            url: 'http://127.0.0.1:4310/upload/direct/abc',
            headers: {
              ...buildDaemonHttpAuthHeaders(DAEMON_TOKEN),
              cookie: `daemon=${DAEMON_TOKEN}`,
              'x-extra': '1',
              'content-type': 'application/zip',
            },
          },
        })
      : new Response(null, { status: 200 }),
  );
}

/** Admits `alice-key` from any of four credential headers, naming its own upload headers. */
function proxyAuthenticatingByAnyCredential(upstreamFetch: DaemonProxyUpstreamFetch) {
  return createDaemonProxy({
    upstreamBaseUrl: 'http://daemon.internal:4310',
    upstreamToken: DAEMON_TOKEN,
    upstreamFetch,
    authenticate: (request): DaemonProxyAuthenticatedClient | null => {
      if (request.headers.get('x-api-key') === 'alice-key') {
        return { tenantId: 'alice', uploadHeaders: { 'x-api-key': 'alice-key' } };
      }
      if (request.headers.get('cookie') === 'session=alice-key') {
        return { tenantId: 'alice', uploadHeaders: { cookie: 'session=alice-key' } };
      }
      const token =
        request.headers.get('x-agent-device-token') ??
        request.headers.get('authorization')?.replace(/^Bearer /, '');
      return token === 'alice-key' ? { tenantId: 'alice' } : null;
    },
  });
}

async function requestTicket(
  proxy: ReturnType<typeof createDaemonProxy>,
  headers: Record<string, string>,
): Promise<Record<string, string>> {
  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/upload/preflight`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  const text = await response.text();
  expect(text).not.toContain(DAEMON_TOKEN);
  const ticketHeaders = (JSON.parse(text) as { upload: { headers: Record<string, string> } }).upload
    .headers;
  for (const value of Object.values(ticketHeaders)) expect(value).not.toContain(DAEMON_TOKEN);
  return ticketHeaders;
}

function uploadChunk(proxy: ReturnType<typeof createDaemonProxy>, headers: Record<string, string>) {
  return proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/upload/direct/abc`, {
      method: 'PUT',
      headers,
      body: 'bytes',
      duplex: 'half',
    } as RequestInit),
  );
}

test.each([
  ['authorization', { authorization: 'Bearer alice-key' }],
  ['x-agent-device-token', { 'x-agent-device-token': 'alice-key' }],
])(
  'with authenticate naming no upload headers, a %s caller gets a ticket with its own credential',
  async (_name, clientHeaders) => {
    const upstream = daemonTicketUpstream();
    const proxy = proxyAuthenticatingByAnyCredential(upstream.fetch);

    const ticketHeaders = await requestTicket(proxy, clientHeaders);

    expect(ticketHeaders).toEqual({ 'content-type': 'application/zip', ...clientHeaders });
  },
);

test.each([
  ['cookie', { cookie: 'session=alice-key' }],
  ['x-api-key', { 'x-api-key': 'alice-key' }],
])(
  'with authenticate naming %s upload headers, the ticket carries exactly those',
  async (_name, uploadHeaders) => {
    const upstream = daemonTicketUpstream();
    const proxy = proxyAuthenticatingByAnyCredential(upstream.fetch);

    const ticketHeaders = await requestTicket(proxy, {
      ...uploadHeaders,
      authorization: 'Bearer unrelated',
    });

    expect(ticketHeaders).toEqual({ 'content-type': 'application/zip', ...uploadHeaders });
  },
);

test('with authenticate, a custom upload header passes authenticate on the direct upload', async () => {
  const upstream = daemonTicketUpstream();
  const proxy = proxyAuthenticatingByAnyCredential(upstream.fetch);
  const ticketHeaders = await requestTicket(proxy, { 'x-api-key': 'alice-key' });

  const upload = await uploadChunk(proxy, ticketHeaders);

  expect(upload.status).toBe(200);
  expect(upstream.requests[1]?.headers.get('x-agent-device-tenant')).toBe('alice');
});

test('an authenticate that never reads headers still yields a working ticket', async () => {
  const upstream = daemonTicketUpstream();
  const proxy = createDaemonProxy({
    upstreamBaseUrl: 'http://daemon.internal:4310',
    upstreamToken: DAEMON_TOKEN,
    upstreamFetch: upstream.fetch,
    authenticate: () => ({ tenantId: 'alice' }),
  });
  const ticketHeaders = await requestTicket(proxy, { authorization: 'Bearer alice-key' });

  const upload = await uploadChunk(proxy, ticketHeaders);

  expect(ticketHeaders).toEqual({
    'content-type': 'application/zip',
    authorization: 'Bearer alice-key',
  });
  expect(upload.status).toBe(200);
  expect(upstream.requests[1]?.headers.get('x-agent-device-tenant')).toBe('alice');
});

test('with a client token, the ticket carries the client token, never the daemon token', async () => {
  const upstream = daemonTicketUpstream();
  const proxy = proxyWith(upstream.fetch);

  const ticketHeaders = await requestTicket(proxy, { authorization: 'Bearer client-secret' });

  expect(ticketHeaders).toEqual({
    'content-type': 'application/zip',
    ...buildDaemonHttpAuthHeaders('client-secret'),
  });
});

test('a ticket whose URL is not a direct upload is refused without credentials', async () => {
  const upstream = recordingUpstream(() =>
    Response.json({
      ok: true,
      uploadId: 'abc',
      upload: {
        url: 'https://elsewhere.example/put/abc',
        headers: buildDaemonHttpAuthHeaders(DAEMON_TOKEN),
      },
    }),
  );
  const response = await proxyWith(upstream.fetch).handle(
    new Request(`${PROXY_ORIGIN}/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).not.toContain(DAEMON_TOKEN);
  expect(body).not.toContain('client-secret');
});

test('with authenticate, request diagnostics are served only for the caller tenant sessions', async () => {
  const upstream = recordingUpstream(() => Response.json({ ok: true }));
  const { proxy } = proxyAuthenticatingWith(upstream.fetch);
  const diagnostics = (session: string) =>
    proxy.handle(
      new Request(
        `${PROXY_ORIGIN}/agent-device/sessions/${encodeURIComponent(session)}/requests/r1/diagnostics`,
        { headers: { authorization: 'Bearer alice-key' } },
      ),
    );

  const other = await diagnostics('bob:default');
  const own = await diagnostics('alice:default');

  expect(other.status).toBe(401);
  expect(own.status).toBe(200);
  expect(upstream.requests).toHaveLength(1);
});

test('without authenticate, the tenant a client declares is forwarded unchanged', async () => {
  const upstream = recordingUpstream(() => Response.json({ jsonrpc: '2.0', id: 1, result: {} }));
  const proxy = proxyWith(upstream.fetch);

  await proxy.handle(
    rpcRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'agent-device.command',
      params: { command: 'devices', meta: { tenantId: 'bob' } },
    }),
  );

  const params = await forwardedParams(upstream.requests[0]);
  expect(params.meta).toEqual({ tenantId: 'bob' });
  expect(params.tenantId).toBeUndefined();
});

test('authenticate returning a tenantId the daemon rejects refuses the request before the daemon', async () => {
  const upstream = recordingUpstream(() => Response.json({ ok: true }));
  const proxy = createDaemonProxy({
    upstreamBaseUrl: 'http://daemon.internal:4310',
    upstreamToken: 'daemon-secret',
    upstreamFetch: upstream.fetch,
    authenticate: () => ({ tenantId: 'alice@example.com' }),
  });

  const response = await proxy.handle(
    new Request(`${PROXY_ORIGIN}/agent-device/upload/preflight`, { method: 'POST', body: '{}' }),
  );

  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(upstream.requests).toHaveLength(0);
});

test.each(['http, https', 'HTTPS', 'http://evil.example/path?'])(
  'upload preflight ignores forwarded headers %s',
  async (forwarded) => {
    const upstream = recordingUpstream(() =>
      Response.json({
        ok: true,
        uploadId: 'abc',
        upload: {
          url: 'http://daemon:4310/upload/direct/abc?part=1',
          headers: { authorization: 'Bearer upstream-secret', 'content-type': 'application/zip' },
        },
      }),
    );
    const response = await proxyWith(upstream.fetch).handle(
      new Request('https://gateway.example.test:8443/agent-device/upload/preflight', {
        method: 'POST',
        headers: {
          authorization: 'Bearer client-secret',
          'x-forwarded-proto': forwarded,
          'x-forwarded-host': 'evil.example',
          forwarded: 'host=evil.example;proto=http',
        },
        body: '{}',
      }),
    );
    const payload = (await response.json()) as {
      upload: { url: string; headers: Record<string, string> };
    };
    expect(payload.upload.url).toBe(
      'https://gateway.example.test:8443/agent-device/upload/direct/abc?part=1',
    );
    expect(payload.upload.headers).toEqual({
      'content-type': 'application/zip',
      ...buildDaemonHttpAuthHeaders('client-secret'),
    });
    expect(JSON.stringify(payload)).not.toContain('upstream-secret');
  },
);

test('fixed public origin rewrites a prefixed ticket and preserves its query', async () => {
  const upstream = recordingUpstream(() =>
    Response.json({
      uploadId: 'abc',
      upload: { url: 'http://daemon/upload/direct/abc?part=1', headers: {} },
    }),
  );
  const proxy = createDaemonProxy({
    upstreamBaseUrl: 'http://daemon',
    upstreamToken: 'secret',
    clientToken: 'client',
    publicOrigin: 'https://PUBLIC.example:8443/',
    upstreamFetch: upstream.fetch,
  });
  const response = await proxy.handle(
    new Request('http://internal/agent-device/upload/preflight', {
      method: 'POST',
      headers: { authorization: 'Bearer client' },
      body: '{}',
    }),
  );
  expect(((await response.json()) as { upload: { url: string } }).upload.url).toBe(
    'https://public.example:8443/agent-device/upload/direct/abc?part=1',
  );
  const denied = await proxy.handle(
    new Request('http://internal/upload/preflight', { method: 'POST', body: '{}' }),
  );
  expect(denied.status).toBe(401);
  expect(upstream.requests).toHaveLength(1);
});

test.each([
  'https://user@example.com',
  'https://example.com/path',
  'https://example.com?',
  'https://example.com#',
  'https://example.com:99999',
  ' https://example.com',
  'ftp://example.com',
])('rejects invalid public origin %s at construction', (publicOrigin) => {
  expect(() =>
    createDaemonProxy({
      upstreamBaseUrl: 'http://daemon',
      upstreamToken: 'secret',
      clientToken: 'client',
      publicOrigin,
    }),
  ).toThrow();
});

test('malformed successful tickets fail without exposing upstream credentials', async () => {
  const upstream = recordingUpstream(() =>
    Response.json({ upload: { url: 'bad', headers: { authorization: 'secret' } } }),
  );
  const response = await proxyWith(upstream.fetch).handle(
    new Request(`${PROXY_ORIGIN}/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('secret');
});

test.each([
  { name: 'missing ID', uploadId: undefined, path: '/upload/direct/abc' },
  { name: 'non-string ID', uploadId: 123, path: '/upload/direct/123' },
  { name: 'empty ID', uploadId: '', path: '/upload/direct/' },
  { name: 'whitespace ID', uploadId: ' abc ', path: '/upload/direct/abc' },
  { name: 'finalize route', uploadId: 'abc', path: '/upload/finalize' },
  { name: 'different direct ID', uploadId: 'abc', path: '/upload/direct/other' },
  { name: 'nested direct route', uploadId: 'abc/extra', path: '/upload/direct/abc/extra' },
])('refuses malformed successful ticket: $name', async ({ uploadId, path }) => {
  const upstream = recordingUpstream(() =>
    Response.json({
      ok: true,
      uploadId,
      upload: { url: `http://daemon${path}`, headers: buildDaemonHttpAuthHeaders(DAEMON_TOKEN) },
    }),
  );
  const response = await proxyWith(upstream.fetch).handle(
    new Request(`${PROXY_ORIGIN}/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).not.toContain(DAEMON_TOKEN);
  expect(body).not.toContain('client-secret');
});

test.each([400, 401, 503])(
  'strips daemon credentials from a ticket in a %s response',
  async (status) => {
    const upstream = recordingUpstream(() =>
      Response.json(
        {
          ok: false,
          code: 'UPLOAD_FAILED',
          uploadId: 'abc',
          upload: {
            url: 'http://daemon/upload/direct/abc',
            headers: buildDaemonHttpAuthHeaders(DAEMON_TOKEN),
          },
        },
        { status },
      ),
    );
    const response = await proxyWith(upstream.fetch).handle(
      new Request(`${PROXY_ORIGIN}/upload/preflight`, {
        method: 'POST',
        headers: { authorization: 'Bearer client-secret' },
        body: '{}',
      }),
    );
    expect(response.status).toBe(status);
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: false,
      code: 'UPLOAD_FAILED',
      upload: {
        url: `${PROXY_ORIGIN}/upload/direct/abc`,
        headers: buildDaemonHttpAuthHeaders('client-secret'),
      },
    });
    expect(JSON.stringify(payload)).not.toContain(DAEMON_TOKEN);
  },
);

test('ordinary JSON preflight errors retain their status and body', async () => {
  const error = { ok: false, code: 'UPLOAD_UNAVAILABLE' };
  const upstream = recordingUpstream(() => Response.json(error, { status: 503 }));
  const response = await proxyWith(upstream.fetch).handle(
    new Request(`${PROXY_ORIGIN}/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual(error);
});

test('unsuccessful plain-text preflight responses pass through', async () => {
  const upstream = recordingUpstream(() => new Response('unavailable', { status: 503 }));
  const response = await proxyWith(upstream.fetch).handle(
    new Request(`${PROXY_ORIGIN}/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret' },
      body: '{}',
    }),
  );
  expect(response.status).toBe(503);
  expect(await response.text()).toBe('unavailable');
});
