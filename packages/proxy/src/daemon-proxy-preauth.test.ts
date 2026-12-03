import net from 'node:net';
import type http from 'node:http';
import { expect, test, vi } from 'vitest';

// The real deadline, scaled down: the proxy's own timer runs on real time.
vi.mock('@agent-device/contracts/daemon-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/contracts/daemon-http')>()),
  DAEMON_RPC_PREAUTH_TIMEOUT_MS: 200,
  DAEMON_RPC_PREAUTH_SLOTS: 1,
}));

const { createDaemonProxy, createDaemonProxyServer } = await import('./daemon-proxy.ts');

function stalledRpcRequest(headers: Record<string, string>): Request {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0"'));
    },
  });
  return new Request('https://gateway.example.test/agent-device/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  } as RequestInit);
}

const UPSTREAM = {
  upstreamBaseUrl: 'http://daemon.internal:4310',
  upstreamToken: 'daemon-secret',
  upstreamFetch: async (): Promise<Response> => {
    throw new Error('an unauthenticated call must not reach the daemon');
  },
};

function proxyWith(options: { clientToken: string } | { authenticate: () => Promise<never> }) {
  return createDaemonProxy({ ...UPSTREAM, ...options });
}

test('a wrong header token is refused before the proxy reads the body', async () => {
  const response = await proxyWith({ clientToken: 'client-secret' }).handle(
    stalledRpcRequest({ authorization: 'Bearer wrong-token' }),
  );
  expect(response.status).toBe(401);
});

test('a caller with no header token that stalls its body is refused at the pre-auth deadline', async () => {
  const response = await proxyWith({ clientToken: 'client-secret' }).handle(stalledRpcRequest({}));
  expect(response.status).toBe(401);
});

test('an authenticate hook that never answers is refused at the pre-auth deadline', async () => {
  const proxy = proxyWith({ authenticate: () => new Promise(() => {}) });
  const request = new Request('https://gateway.example.test/agent-device/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent_device.command', params: {} }),
  });
  const next = request.clone();
  expect((await proxy.handle(request)).status).toBe(401);
  // The hook still runs, but the expired caller's slot is free for the next one.
  expect((await proxy.handle(next)).status).toBe(401);
});

test('a second unauthenticated caller is refused with a retryable 503 while the slot is held', async () => {
  const proxy = proxyWith({ clientToken: 'client-secret' });
  const first = proxy.handle(stalledRpcRequest({}));
  const response = await proxy.handle(stalledRpcRequest({}));
  expect(response.status).toBe(503);
  const body = (await response.json()) as { error: { data: Record<string, unknown> } };
  expect(body.error.data).toMatchObject({
    retriable: true,
    details: { reason: 'remote_preauth_busy', dispatched: 'no' },
  });
  expect((await first).status).toBe(401);
});

/** Sends the head and part of a 1 KiB `/rpc` body, then collects what the proxy writes until it closes. */
async function stalledNodeExchange(server: http.Server, headers: string): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let received = '';
  socket.on('data', (chunk) => (received += chunk.toString('utf8')));
  try {
    socket.write(
      `POST /agent-device/rpc HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}` +
        'Content-Type: application/json\r\nContent-Length: 1024\r\n\r\n{"jsonrpc":"2.0"',
    );
    let fallback: NodeJS.Timeout | undefined;
    const closed = await new Promise<boolean>((resolve) => {
      socket.once('close', () => resolve(true));
      fallback = setTimeout(() => resolve(false), 2_000);
    }).finally(() => clearTimeout(fallback));
    expect(closed, 'the proxy closed the connection').toBe(true);
    return received;
  } finally {
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('over node:http a wrong header token is answered 401 and the connection is closed', async () => {
  const received = await stalledNodeExchange(
    createDaemonProxyServer({ ...UPSTREAM, clientToken: 'client-secret' }),
    'Authorization: Bearer wrong-token\r\n',
  );
  expect(received).toMatch(/^HTTP\/1\.1 401 /);
  expect(received.toLowerCase()).toContain('connection: close');
});

test('over node:http a header-token call pipelined behind a queued 503 is never forwarded', async () => {
  const slowAnswer = Promise.withResolvers<void>();
  let forwarded = 0;
  const server = createDaemonProxyServer({
    ...UPSTREAM,
    clientToken: 'client-secret',
    upstreamFetch: async () => {
      forwarded += 1;
      await slowAnswer.promise;
      return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const head =
    'POST /agent-device/rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n';
  const call = '{"jsonrpc":"2.0","id":1,"method":"agent_device.command","params":{}}';
  const authed = `${head}Authorization: Bearer client-secret\r\nContent-Length: ${call.length}\r\n\r\n${call}`;
  const holder = net.connect(port, '127.0.0.1');
  const socket = net.connect(port, '127.0.0.1');
  holder.on('error', () => {});
  socket.on('error', () => {});
  try {
    holder.write(`${head}Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    let received = '';
    socket.on('data', (chunk) => (received += chunk.toString('utf8')));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.write(`${authed}${head}Content-Length: 1\r\n\r\nx${authed}`);
    setTimeout(() => slowAnswer.resolve(), 100);
    await closed;
    expect(received.match(/HTTP\/1\.1 \d+/g)).toEqual(['HTTP/1.1 200', 'HTTP/1.1 503']);
    expect(forwarded).toBe(1);
  } finally {
    slowAnswer.resolve();
    holder.destroy();
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('an authenticate rejection on a first diagnostics request is answered, not leaked', async () => {
  const proxy = createDaemonProxy({
    ...UPSTREAM,
    authenticate: () => Promise.reject(new Error('identity service down')),
  });
  const response = await proxy.handle(
    new Request('https://gateway.example.test/agent-device/sessions/s/requests/r/diagnostics'),
  );
  expect(response.status).toBe(500);
});

test('over node:http a body that stalls past the pre-auth deadline is answered 401 and closed', async () => {
  const received = await stalledNodeExchange(
    createDaemonProxyServer({ ...UPSTREAM, clientToken: 'client-secret' }),
    '',
  );
  expect(received).toMatch(/^HTTP\/1\.1 401 /);
  expect(received.toLowerCase()).toContain('connection: close');
});
