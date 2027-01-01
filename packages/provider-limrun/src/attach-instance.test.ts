import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { awaitLimrunAttach } from './attach-instance.ts';
import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import { createLimrunRuntime } from './runtime.ts';

afterEach(() => {
  vi.useRealTimers();
});

const unanswered = {
  message:
    'The Limrun device did not answer. It was most likely stopped, for example after being idle.',
  details: { reason: 'limrun_attach_unanswered' },
};

/** An endpoint that refuses the handshake, as the address of a stopped instance does. */
function refusingServer() {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method ?? '');
    res.end();
  });
  const refused = Promise.withResolvers<void>();
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    refused.resolve();
  });
  return { server, requests, refused: refused.promise };
}

// The real SDK against the refusing endpoint.
test('attaching to a stopped Android instance fails at the limit and creates nothing', async (context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const { server, requests, refused } = refusingServer();
  const origin = `127.0.0.1:${await listenOnLoopback(server)}`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const runtime = createLimrunRuntime(
    {
      instances: {
        android: { apiUrl: `http://${origin}`, token: 'token', adbUrl: `ws://${origin}` },
      },
    },
    stubLimrunRuntimeDependencies(),
  );
  const lease: DeviceLease = {
    leaseId: 'lease-1',
    tenantId: 'team-a',
    runId: 'run-a',
    backend: 'android-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60_001,
  };
  try {
    const attach = expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject(
      unanswered,
    );
    await refused;
    await vi.advanceTimersByTimeAsync(45_000);
    await attach;
    expect(requests).toEqual([]);
  } finally {
    vi.useRealTimers();
    await runtime.shutdown();
    await closeLoopbackServer(server);
  }
});

test('a connection that opens after the limit is closed again', async () => {
  vi.useFakeTimers();
  const connecting = Promise.withResolvers<{ disconnect(): void }>();
  const attach = expect(awaitLimrunAttach(connecting.promise)).rejects.toMatchObject(unanswered);
  await vi.advanceTimersByTimeAsync(45_000);
  await attach;
  const disconnect = vi.fn();
  connecting.resolve({ disconnect });
  await vi.advanceTimersByTimeAsync(0);
  expect(disconnect).toHaveBeenCalledOnce();
});

test('an immediate connection error keeps its own text', async () => {
  const refused = new Error('Invalid URL');
  await expect(awaitLimrunAttach(Promise.reject(refused))).rejects.toBe(refused);
});

// Nothing else keeps this process alive, so an unreferenced limit would let it end with 0.
test('a standalone verification of a stopped Android instance exits with its error', async (context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const { server } = refusingServer();
  const origin = `127.0.0.1:${await listenOnLoopback(server)}`;
  const script = `
    const wait = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...args) => wait(run, ms === 45_000 ? 100 : ms, ...args);
    const { verifyLimrunConnection } = await import(${JSON.stringify(new URL('./connection-verification.ts', import.meta.url).href)});
    verifyLimrunConnection({
      clientVersion: '0', platform: 'android',
      instances: { android: { apiUrl: 'http://${origin}', token: 't', adbUrl: 'ws://${origin}' } },
    }).catch((error) => { console.log(error.message); process.exitCode = 3; });`;
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', script],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  try {
    const [code] = await once(child, 'close');
    expect({ code, output }).toEqual({
      code: 3,
      output: 'Limrun Android instance access failed.\n',
    });
  } finally {
    child.kill();
    await closeLoopbackServer(server);
  }
});
