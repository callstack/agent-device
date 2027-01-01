import { createServer } from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { closeLoopbackServer, listenOnLoopback } from '@agent-device/test-kit';
import { awaitLimrunAttach } from './attach-instance.ts';
import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import { createLimrunRuntime } from './runtime.ts';

afterEach(() => {
  vi.useRealTimers();
});

const unanswered = {
  message:
    'Could not connect to the Limrun device. It was most likely stopped, for example after being idle.',
  details: {
    reason: 'limrun_attach_unanswered',
    hint: expect.stringContaining('run agent-device disconnect, then connect again'),
  },
};

// The real SDK against an endpoint that refuses the handshake, as the address of a stopped instance does.
test.each(['ios', 'android'] as const)(
  'attaching to a stopped %s instance fails within the budget and creates nothing',
  async (platform) => {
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
    const origin = `127.0.0.1:${await listenOnLoopback(server)}`;
    const access = { apiUrl: `http://${origin}`, token: 'token' };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const runtime = createLimrunRuntime(
      {
        instances:
          platform === 'ios'
            ? { ios: access }
            : { android: { ...access, adbUrl: `ws://${origin}` } },
      },
      stubLimrunRuntimeDependencies(),
    );
    const lease: DeviceLease = {
      leaseId: 'lease-1',
      tenantId: 'team-a',
      runId: 'run-a',
      backend: `${platform}-instance`,
      leaseProvider: 'limrun',
      createdAt: 1,
      heartbeatAt: 1,
      expiresAt: 60_001,
    };
    try {
      const attach = expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject(
        unanswered,
      );
      await refused.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await attach;
      expect(requests).toEqual([]);
    } finally {
      vi.useRealTimers();
      await runtime.shutdown();
      await closeLoopbackServer(server);
    }
  },
);

test('a connection that opens after the budget is closed again', async () => {
  vi.useFakeTimers();
  const connecting = Promise.withResolvers<{ disconnect(): void }>();
  const attach = expect(awaitLimrunAttach(connecting.promise)).rejects.toMatchObject(unanswered);
  await vi.advanceTimersByTimeAsync(10_000);
  await attach;
  const disconnect = vi.fn();
  connecting.resolve({ disconnect });
  await vi.advanceTimersByTimeAsync(0);
  expect(disconnect).toHaveBeenCalledOnce();
});
