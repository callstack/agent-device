import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';

// The real deadline, scaled down: the daemon's own timer runs on real time.
vi.mock('@agent-device/contracts/daemon-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/contracts/daemon-http')>()),
  DAEMON_RPC_PREAUTH_TIMEOUT_MS: 200,
  DAEMON_RPC_PREAUTH_SLOTS: 1,
}));

const RPC_HEAD = 'POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n';

async function startDaemon(env: NodeJS.ProcessEnv = process.env) {
  const { createDaemonHttpServer } = await import('./http-server.ts');
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env,
    cwd: process.cwd(),
  });
  return { server, port: await listenOnLoopback(server) };
}

function connect(port: number): net.Socket {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  return socket;
}

test('an unauthenticated rpc caller that stalls its body is closed at the pre-auth deadline', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { createDaemonHttpServer } = await import('./http-server.ts');
  let handlerCalls = 0;
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => {
      handlerCalls += 1;
      return { ok: true, data: {} };
    },
    env: process.env,
    cwd: process.cwd(),
  });
  const port = await listenOnLoopback(server);
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    let received = '';
    socket.on('data', (chunk) => (received += chunk.toString('utf8')));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const startedAt = Date.now();
    // No token header, so the token can only be in a body that never finishes.
    socket.write(
      'POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n' +
        'Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"',
    );
    await closed;
    assert.ok(Date.now() - startedAt < 2_000, 'the deadline, not a Node ceiling, closed it');
    assert.deepEqual(received.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 401']);
    assert.equal(handlerCalls, 0);
  } finally {
    socket.destroy();
    await closeLoopbackServer(server);
  }
});

test('a caller over the pre-auth slot limit gets a retryable 503 and a closed connection', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { server, port } = await startDaemon();
  const holder = connect(port);
  const excess = connect(port);
  try {
    const held = new Promise((resolve) => server.once('request', resolve));
    holder.write(`${RPC_HEAD}Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"`);
    await held;
    let received = '';
    excess.on('data', (chunk) => (received += chunk.toString('utf8')));
    const closed = new Promise<void>((resolve) => excess.once('close', () => resolve()));
    excess.write(`${RPC_HEAD}Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"`);
    await closed;
    assert.match(received, /^HTTP\/1\.1 503 /);
    assert.match(received, /"reason":"remote_preauth_busy"/);
    assert.match(received, /"retriable":true/);
  } finally {
    holder.destroy();
    excess.destroy();
    await closeLoopbackServer(server);
  }
});

test('a caller that leaves while the auth hook runs aborts the hook signal', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const dir = mkdtempForTestSync('preauth-hook-');
  const hookPath = path.join(dir, 'hook.mjs');
  fs.writeFileSync(
    hookPath,
    `export default ({ signal }) => new Promise(() => {
      globalThis.__preauthHook.started();
      signal.addEventListener('abort', () => globalThis.__preauthHook.aborted());
    });`,
  );
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  Object.assign(globalThis, {
    __preauthHook: { started: started.resolve, aborted: aborted.resolve },
  });
  const { server, port } = await startDaemon({
    ...process.env,
    AGENT_DEVICE_HTTP_AUTH_HOOK: hookPath,
  });
  const socket = connect(port);
  try {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'agent_device.command',
      params: { command: 'devices' },
    });
    socket.write(`${RPC_HEAD}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await started.promise;
    socket.destroy();
    await aborted.promise;
  } finally {
    socket.destroy();
    await closeLoopbackServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
    Reflect.deleteProperty(globalThis, '__preauthHook');
  }
});

test('a refusal queued behind an earlier answer frees its pre-auth slot before that answer', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { createDaemonHttpServer } = await import('./http-server.ts');
  const slowAnswer = Promise.withResolvers<void>();
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => {
      await slowAnswer.promise;
      return { ok: true, data: {} };
    },
    env: process.env,
    cwd: process.cwd(),
  });
  const port = await listenOnLoopback(server);
  const pipelined = connect(port);
  const next = connect(port);
  try {
    const refused = new Promise<void>((resolve) => {
      let requests = 0;
      server.on('request', (req: NodeJS.ReadableStream) => {
        if (++requests === 2) req.once('end', () => setImmediate(resolve));
      });
    });
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'agent_device.command',
      params: { command: 'devices' },
    });
    pipelined.write(
      `${RPC_HEAD}x-agent-device-token: daemon-secret\r\nContent-Length: ${call.length}\r\n\r\n${call}` +
        `${RPC_HEAD}Content-Length: 1\r\n\r\nx`,
    );
    await refused;
    let received = '';
    next.on('data', (chunk) => (received += chunk.toString('utf8')));
    const closed = new Promise<void>((resolve) => next.once('close', () => resolve()));
    next.write(`${RPC_HEAD}Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"`);
    await closed;
    assert.doesNotMatch(received, /503/, 'the queued refusal held no slot');
  } finally {
    slowAnswer.resolve();
    pipelined.destroy();
    next.destroy();
    await closeLoopbackServer(server);
  }
});

const CALL = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'agent_device.command',
  params: { command: 'devices' },
});
const AUTHED_CALL = `${RPC_HEAD}x-agent-device-token: daemon-secret\r\nContent-Length: ${CALL.length}\r\n\r\n${CALL}`;

async function startSlowDaemon() {
  const { createDaemonHttpServer } = await import('./http-server.ts');
  const slowAnswer = Promise.withResolvers<void>();
  const handled = { calls: 0 };
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => {
      handled.calls += 1;
      await slowAnswer.promise;
      return { ok: true, data: {} };
    },
    env: process.env,
    cwd: process.cwd(),
  });
  return { server, port: await listenOnLoopback(server), slowAnswer, handled };
}

async function readUntilClosed(socket: net.Socket, write: string): Promise<string> {
  let received = '';
  socket.on('data', (chunk) => (received += chunk.toString('utf8')));
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.write(write);
  await closed;
  return received;
}

test('a pre-auth deadline behind a queued answer refuses once with 401 and closes after it', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { server, port, slowAnswer } = await startSlowDaemon();
  const socket = connect(port);
  try {
    const exchange = readUntilClosed(
      socket,
      `${AUTHED_CALL}${RPC_HEAD}Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"`,
    );
    setTimeout(() => slowAnswer.resolve(), 400);
    const received = await exchange;
    assert.deepEqual(received.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 401']);
    assert.match(received.slice(received.indexOf('HTTP/1.1 401')), /connection: close/i);
  } finally {
    slowAnswer.resolve();
    socket.destroy();
    await closeLoopbackServer(server);
  }
});

test('a header-token call pipelined behind a queued 503 is declined before dispatch', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { server, port, slowAnswer, handled } = await startSlowDaemon();
  const holder = connect(port);
  const socket = connect(port);
  try {
    const held = new Promise((resolve) => server.once('request', resolve));
    holder.write(`${RPC_HEAD}Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"`);
    await held;
    const exchange = readUntilClosed(
      socket,
      `${AUTHED_CALL}${RPC_HEAD}Content-Length: 1\r\n\r\nx${AUTHED_CALL}`,
    );
    setTimeout(() => slowAnswer.resolve(), 100);
    const received = await exchange;
    assert.deepEqual(received.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 503']);
    assert.equal(handled.calls, 1, 'the later header-token call never ran');
  } finally {
    slowAnswer.resolve();
    holder.destroy();
    socket.destroy();
    await closeLoopbackServer(server);
  }
});
