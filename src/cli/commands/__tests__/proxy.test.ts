// #3420: the proxy command's startup path — daemon-backed upstream resolution, client-token
// sourcing, and real loopback binding — is pinned through the command handler itself. The
// daemon-resolution seam (`ensureProxyUpstreamDaemon`) and the output sink are mocked at the module boundary the
// command consumes; the proxy server and its listen are the real ones.
import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, test, vi } from 'vitest';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
  bindTestCommandHost,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';

const mocks = vi.hoisted(() => ({
  ensureProxyUpstreamDaemon: vi.fn(),
  writeCommandOutput: vi.fn(async (..._args: unknown[]) => undefined),
  createdServers: [] as http.Server[],
  listenArgs: [] as { port: number; host: string }[],
}));

vi.mock('@agent-device/daemon-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-client')>()),
  ensureProxyUpstreamDaemon: mocks.ensureProxyUpstreamDaemon,
}));
vi.mock('@agent-device/proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/proxy')>();
  return {
    ...actual,
    createDaemonProxyServer: (options: Parameters<typeof actual.createDaemonProxyServer>[0]) => {
      const server = actual.createDaemonProxyServer(options);
      // Record what the command asks the real server to bind; the bind itself stays real.
      const listen = server.listen.bind(server);
      server.listen = ((port?: number, host?: string, callback?: () => void) => {
        mocks.listenArgs.push({ port: port ?? 0, host: String(host) });
        return listen(port, host, callback);
      }) as typeof server.listen;
      mocks.createdServers.push(server);
      return server;
    },
  };
});
vi.mock('../shared.ts', () => ({ writeCommandOutput: mocks.writeCommandOutput }));

import { assertRemoteServesCheckedRpc } from '@agent-device/daemon-client';
import { proxyCommand, renderProxyStartup } from '../proxy.ts';
import type { AgentDeviceClient } from '@agent-device/command-surface';

bindTestCommandHost();

// The proxy command never reads the client; a typed stub that throws on any access proves it
// without the `{} as never` blind cast.
const unreferencedClient = new Proxy({} as AgentDeviceClient, {
  get: () => {
    throw new Error('proxy must not touch the client');
  },
});

afterEach(async () => {
  vi.clearAllMocks();
  mocks.listenArgs.splice(0, mocks.listenArgs.length);
  const servers = mocks.createdServers.splice(0, mocks.createdServers.length);
  for (const server of servers) {
    await closeLoopbackServer(server);
  }
});

function runProxy(flags: Partial<Parameters<typeof proxyCommand>[0]['flags']> = {}) {
  // The command streams its startup card and then serves until interrupted, so the handler
  // promise intentionally never settles; the test observes the emitted output and lets it float.
  void proxyCommand({
    host: createTestHostEnvironment(),
    positionals: [],
    flags: { json: true, help: false, version: false, ...flags },
    client: unreferencedClient,
  });
}

async function waitForStartupOutput(): Promise<{
  data: Record<string, unknown>;
  render: () => string;
}> {
  await vi.waitFor(() => {
    assert.equal(mocks.writeCommandOutput.mock.calls.length, 1);
  });
  const call = mocks.writeCommandOutput.mock.calls[0]!;
  return {
    data: call[1] as Record<string, unknown>,
    render: call[2] as () => string,
  };
}

test('proxy rejects positional arguments', async () => {
  await assert.rejects(
    proxyCommand({
      host: createTestHostEnvironment(),
      positionals: ['extra'],
      flags: { json: true, help: false, version: false },
      client: unreferencedClient,
    }),
    (error: { code?: string }) => error.code === 'INVALID_ARGS',
  );
  assert.equal(mocks.ensureProxyUpstreamDaemon.mock.calls.length, 0);
});

test('proxy refuses to start when the local daemon has no HTTP endpoint', async () => {
  mocks.ensureProxyUpstreamDaemon.mockResolvedValue({
    httpPort: undefined,
    token: 'daemon-secret',
    stateDir: resolveDaemonPaths(undefined, { env: {}, cwd: process.cwd() }).baseDir,
  });

  await assert.rejects(
    proxyCommand({
      host: createTestHostEnvironment(),
      positionals: [],
      flags: { json: true, help: false, version: false },
      client: unreferencedClient,
    }),
    (error: { code?: string; details?: { hint?: string } }) =>
      error.code === 'COMMAND_FAILED' && /fresh --state-dir/.test(String(error.details?.hint)),
  );
  assert.equal(mocks.writeCommandOutput.mock.calls.length, 0);
});

test('proxy binds a loopback listener and reports the supplied client token', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const stateDir = mkdtempForTestSync('agent-device-proxy-start-');
  mocks.ensureProxyUpstreamDaemon.mockResolvedValue({
    httpPort: 54321,
    token: 'daemon-secret',
    stateDir: resolveDaemonPaths(stateDir).baseDir,
  });

  runProxy({
    stateDir,
    // The trimmed flag value becomes the client token instead of a generated one.
    daemonAuthToken: '  proxy-token  ',
  });
  const { data, render } = await waitForStartupOutput();

  assert.deepEqual(mocks.listenArgs, [{ port: 0, host: '127.0.0.1' }]);
  assert.equal(data.upstreamBaseUrl, 'http://127.0.0.1:54321');
  assert.equal(data.token, 'proxy-token');
  assert.equal(data.stateDir, resolveDaemonPaths(stateDir).baseDir);
  const proxyBaseUrl = String(data.proxyBaseUrl);
  assert.match(proxyBaseUrl, /^http:\/\/(127\.0\.0\.1|\[::1\]):\d+$/);
  assert.equal(data.agentDeviceBaseUrl, `${proxyBaseUrl}/agent-device`);
  const startupCard = render();
  // The human render is the exported startup-card renderer applied to the emitted payload.
  assert.equal(
    startupCard,
    renderProxyStartup(data as unknown as Parameters<typeof renderProxyStartup>[0]),
  );
  assert.match(startupCard, /Proxy listening at/);
  assert.ok(startupCard.includes(proxyBaseUrl));
  // The daemon the proxy fronts is resolved from the flag's state dir.
  assert.equal(mocks.ensureProxyUpstreamDaemon.mock.calls[0]![0].stateDir, stateDir);
});

test('proxy honors proxy host and port flags and mints a token when none is supplied', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  mocks.ensureProxyUpstreamDaemon.mockResolvedValue({
    httpPort: 54322,
    token: 'daemon-secret',
    stateDir: resolveDaemonPaths(undefined, { env: {}, cwd: process.cwd() }).baseDir,
  });
  // Reserve a real port through an ephemeral bind so the flag value is distinguishable
  // from the `0` default the command would otherwise pass to listen.
  const sentinel = http.createServer();
  const reservedPort = await listenOnLoopback(sentinel);
  await closeLoopbackServer(sentinel);

  runProxy({ proxyHost: ' localhost ', proxyPort: reservedPort });
  const { data } = await waitForStartupOutput();

  assert.deepEqual(mocks.listenArgs, [{ port: reservedPort, host: 'localhost' }]);
  // The reported URL carries the bound address, which names the reserved port either way.
  assert.match(String(data.proxyBaseUrl), /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/);
  assert.ok(String(data.proxyBaseUrl).endsWith(`:${reservedPort}`));
  assert.match(String(data.token), /^[0-9a-f]{64}$/);
});

test('proxy rejects an invalid public origin before starting the daemon', async () => {
  await assert.rejects(
    proxyCommand({
      host: createTestHostEnvironment(),
      positionals: [],
      flags: { json: true, help: false, version: false, publicOrigin: 'https://example.com/path' },
      client: unreferencedClient,
    }),
    (error: { code?: string }) => error.code === 'INVALID_ARGS',
  );
  assert.equal(mocks.ensureProxyUpstreamDaemon.mock.calls.length, 0);
  assert.equal(mocks.createdServers.length, 0);
});

test('proxy flag selects the public origin for an authenticated upload ticket', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const upstream = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        uploadId: 'id',
        upload: {
          url: 'http://127.0.0.1/upload/direct/id?part=1',
          headers: { authorization: 'Bearer daemon-secret' },
        },
      }),
    );
  });
  const port = await listenOnLoopback(upstream);
  try {
    mocks.ensureProxyUpstreamDaemon.mockResolvedValue({
      isCurrent: async () => true,
      httpPort: port,
      token: 'daemon-secret',
      stateDir: '/tmp',
    });
    runProxy({ publicOrigin: 'https://public.example:8443', daemonAuthToken: 'client-secret' });
    const { data } = await waitForStartupOutput();
    const response = await fetch(`${data.proxyBaseUrl}/agent-device/upload/preflight`, {
      method: 'POST',
      headers: { authorization: 'Bearer client-secret', 'x-forwarded-proto': 'http' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    const ticket = (await response.json()) as {
      upload: { url: string; headers: Record<string, string> };
    };
    assert.equal(
      ticket.upload.url,
      'https://public.example:8443/agent-device/upload/direct/id?part=1',
    );
    assert.equal(ticket.upload.headers.authorization, 'Bearer client-secret');
    assert.doesNotMatch(JSON.stringify(ticket), /daemon-secret/);
  } finally {
    await closeLoopbackServer(upstream);
  }
});

test('proxy only ensures again after the bound registration changes', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const seen: (string | undefined)[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.end('{}');
  });
  const httpPort = await listenOnLoopback(upstream);
  try {
    let current = true;
    const initial = { httpPort, token: 'first', stateDir: '/tmp', isCurrent: async () => current };
    mocks.ensureProxyUpstreamDaemon.mockResolvedValueOnce(initial).mockResolvedValue({
      ...initial,
      token: 'second',
      isCurrent: async () => true,
      assertCurrent: vi.fn(),
    });
    runProxy({ daemonAuthToken: 'client-secret' });
    const { data } = await waitForStartupOutput();
    const forward = async () => {
      const response = await fetch(`${data.agentDeviceBaseUrl}/rpc`, {
        method: 'POST',
        headers: { authorization: 'Bearer client-secret', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'agent_device.command',
          params: { command: 'devices' },
        }),
      });
      assert.equal(response.status, 200);
      await response.text();
    };
    await forward();
    await forward();
    assert.equal(mocks.ensureProxyUpstreamDaemon.mock.calls.length, 1);
    current = false;
    await forward();
    await forward();
    assert.equal(mocks.ensureProxyUpstreamDaemon.mock.calls.length, 2);
    assert.deepEqual(seen, ['Bearer first', 'Bearer first', 'Bearer second', 'Bearer second']);
  } finally {
    await closeLoopbackServer(upstream);
  }
});

test('checked connect recovers an idle proxy and classifies a refused upstream as unavailable', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const headers: http.IncomingHttpHeaders[] = [];
  const upstream = http.createServer((req, res) => {
    headers.push(req.headers);
    res.end(
      JSON.stringify({ ok: true, service: 'agent-device-daemon', capabilities: ['checked-rpc'] }),
    );
  });
  const httpPort = await listenOnLoopback(upstream);
  try {
    const expired = { httpPort, token: 'old', stateDir: '/tmp', isCurrent: async () => false };
    const replacement = {
      ...expired,
      token: 'new',
      isCurrent: async () => true,
      assertCurrent: vi.fn(),
    };
    mocks.ensureProxyUpstreamDaemon.mockResolvedValueOnce(expired).mockResolvedValue(replacement);
    runProxy({ daemonAuthToken: 'client-secret' });
    const { data } = await waitForStartupOutput();
    const connectCheckedRpc = () =>
      assertRemoteServesCheckedRpc(
        { daemonBaseUrl: String(data.agentDeviceBaseUrl), daemonAuthToken: 'client-secret' },
        createTestHostEnvironment(),
      );
    assert.ok(await connectCheckedRpc());
    assert.equal(replacement.assertCurrent.mock.calls.length, 1);
    assert.equal(headers.length, 1);
    assert.equal(headers[0]?.authorization, undefined);
    assert.equal(headers[0]?.['x-agent-device-token'], undefined);
    await closeLoopbackServer(upstream);
    await assert.rejects(connectCheckedRpc(), {
      details: { reason: 'remote_daemon_unavailable', attempts: 1, dispatched: 'no' },
    });
  } finally {
    if (upstream.listening) await closeLoopbackServer(upstream);
  }
});
