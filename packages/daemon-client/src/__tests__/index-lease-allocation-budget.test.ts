import assert from 'node:assert/strict';
import http from 'node:http';
import { INTERNAL_COMMANDS } from '@agent-device/command-registry/catalog';
import { AppError } from '@agent-device/kernel/errors';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { test, vi } from 'vitest';
import { sendToDaemon, type DaemonResponse } from '../index.ts';

const SUCCESS: DaemonResponse = { ok: true, data: {} };

async function withPendingRemoteAllocation(
  leaseProvider: string,
  run: (request: Promise<DaemonResponse>, reply: () => void) => Promise<void>,
): Promise<void> {
  let onRpc!: (reply: () => void) => void;
  const rpc = new Promise<() => void>((resolve) => {
    onRpc = resolve;
  });
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.end();
      return;
    }
    req.setEncoding('utf8');
    let body = '';
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const { id } = JSON.parse(body) as { id: string };
      onRpc(() => res.end(JSON.stringify({ jsonrpc: '2.0', id, result: SUCCESS })));
    });
  });
  const aborting = new AbortController();
  try {
    const port = await listenOnLoopback(server);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const request = sendToDaemon(
      {
        command: INTERNAL_COMMANDS.leaseAllocate,
        session: 'default',
        positionals: [],
        flags: {
          daemonBaseUrl: `http://127.0.0.1:${port}`,
          stateDir: mkdtempForTestSync('agent-device-lease-budget-'),
        },
        meta: { leaseProvider, leaseBackend: 'ios-instance' },
      },
      { authToken: 'test-token', signal: aborting.signal },
    );
    const reply = await Promise.race([
      rpc,
      request.then(() => assert.fail('allocation completed before the RPC arrived')),
    ]);
    await run(request, reply);
  } finally {
    aborting.abort();
    vi.useRealTimers();
    await closeLoopbackServer(server);
  }
}

test('a remote proxy allocation may finish at 390 seconds', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  await withPendingRemoteAllocation('proxy', async (request, reply) => {
    await vi.advanceTimersByTimeAsync(390_000);
    reply();
    assert.deepEqual(await request, SUCCESS);
  });
});

for (const { provider, timeoutMs } of [
  { provider: 'proxy', timeoutMs: 405_000 },
  { provider: 'limrun', timeoutMs: 330_000 },
]) {
  test(`remote ${provider} allocation times out at ${timeoutMs} ms`, async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;

    await withPendingRemoteAllocation(provider, async (request) => {
      await vi.advanceTimersByTimeAsync(405_000);
      await assert.rejects(request, (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'daemon_transport_timeout');
        assert.equal(error.details?.timeoutMs, timeoutMs);
        return true;
      });
    });
  });
}
