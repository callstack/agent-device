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
import { normalizeError } from '@agent-device/kernel/errors';
import { awaitLimrunAttach } from './attach-instance.ts';
import { connectLimrunInstanceClient } from './instance-error-scrubbing.ts';
import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import { createLimrunRuntime } from './runtime.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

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

function leaseFor(platform: 'android' | 'ios'): DeviceLease {
  return {
    leaseId: 'lease-1',
    tenantId: 'team-a',
    runId: 'run-a',
    backend: `${platform}-instance`,
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60_001,
  };
}

/** The failure of allocating an attached instance with the real SDK. */
async function allocationFailure(platform: 'android' | 'ios', apiUrl: string): Promise<unknown> {
  const access = { apiUrl, token: 'token', adbUrl: 'ws://127.0.0.1:1' };
  const runtime = createLimrunRuntime(
    { instances: { [platform]: access } },
    stubLimrunRuntimeDependencies(),
  );
  try {
    return await runtime.leaseLifecycle.allocate!(leaseFor(platform)).then(
      () => undefined,
      (error: unknown) => error,
    );
  } finally {
    await runtime.shutdown();
  }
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
  try {
    await expect(runtime.leaseLifecycle.allocate!(leaseFor('android'))).rejects.toMatchObject(
      unanswered,
    );
  } finally {
    await runtime.shutdown();
    await closeLoopbackServer(server);
  }
});

test.each(['nonsense', 'localhost:1234'])(
  'an invalid instance URL keeps its own error: %s',
  async (apiUrl) => {
    const failure = await allocationFailure('android', apiUrl);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toHaveProperty('details.reason');
    expect((failure as Error).message).toMatch(/URL/);
  },
);

test.each(['android', 'ios'] as const)(
  'an invalid proxy setting is named without its value: %s',
  async (platform) => {
    for (const name of ['HTTPS_PROXY', 'https_proxy']) {
      vi.stubEnv(name, 'http://user:dummyvalue@proxy.invalid:bad');
    }
    for (const name of ['NO_PROXY', 'no_proxy']) vi.stubEnv(name, '');
    const published = normalizeError(
      await allocationFailure(platform, 'https://instance.invalid/api'),
    );
    expect(published.details).toMatchObject({ reason: 'limrun_proxy_failed' });
    expect(JSON.stringify(published)).not.toMatch(/dummyvalue|proxy\.invalid/);
    expect(published).not.toHaveProperty('cause');
  },
);

test('a connect error that contains the token is still an unanswered attach', async () => {
  const connecting = connectLimrunInstanceClient(
    async (): Promise<object> => {
      throw new Error('refused secret-token');
    },
    { token: 'secret-token' },
  );
  await expect(awaitLimrunAttach(connecting)).rejects.toMatchObject(unanswered);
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
