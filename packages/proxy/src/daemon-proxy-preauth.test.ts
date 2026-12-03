import { expect, test, vi } from 'vitest';

// The real deadline, scaled down: the proxy's own timer runs on real time.
vi.mock('@agent-device/contracts/daemon-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/contracts/daemon-http')>()),
  DAEMON_RPC_PREAUTH_TIMEOUT_MS: 200,
}));

const { createDaemonProxy } = await import('./daemon-proxy.ts');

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
  expect((await proxy.handle(request)).status).toBe(401);
});
