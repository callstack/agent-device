import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { awaitLimrunAttach } from './attach-instance.ts';
import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import { createLimrunRuntime } from './runtime.ts';

const unanswered = {
  message:
    'The Limrun device did not answer. It was most likely stopped, for example after being idle. A wrong token or a network problem looks the same.',
  details: { reason: 'limrun_attach_unanswered' },
};

/** An endpoint that refuses the handshake, as the address of a stopped instance does. */
function refusingServer() {
  const server = createServer();
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });
  return server;
}

// The real SDK against the refusing endpoint.
test('attaching to a stopped Android instance fails with a typed reason', async (context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const server = refusingServer();
  const origin = `127.0.0.1:${await listenOnLoopback(server)}`;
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
    await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject(unanswered);
  } finally {
    await runtime.shutdown();
    await closeLoopbackServer(server);
  }
});

test('an invalid instance URL keeps its own text', async () => {
  const refused = new TypeError('Invalid URL');
  await expect(awaitLimrunAttach(Promise.reject(refused))).rejects.toBe(refused);
});

// Nothing else keeps this process alive, so a connect that never settles would let it end with 0.
test('a standalone verification of a stopped Android instance exits with its error', async (context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const server = refusingServer();
  const origin = `127.0.0.1:${await listenOnLoopback(server)}`;
  const script = `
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
