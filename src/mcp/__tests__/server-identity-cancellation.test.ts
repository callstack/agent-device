import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import * as daemonClient from '@agent-device/daemon-client';
import { createMcpPayloadHandler, createMcpStdioSession } from '../server.ts';

const { factory } = vi.hoisted(() => ({
  factory: { stalled: false, started: false, release: undefined as (() => void) | undefined },
}));

// The identity factory is the seam a slow plugin stalls at. While it stalls, the tool queue and
// the session shutdown must not wait on it, and its late answer must dispatch nothing.
vi.mock('@agent-device/plugins/plugin-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/plugins/plugin-sync')>();
  return {
    ...actual,
    resolveDarwinIdentityReader: vi.fn(async (env: NodeJS.ProcessEnv) => {
      if (!factory.stalled) return await actual.resolveDarwinIdentityReader(env);
      factory.started = true;
      await new Promise<void>((resolve) => {
        factory.release = resolve;
      });
      return undefined;
    }),
  };
});

afterEach(() => {
  factory.stalled = false;
  factory.started = false;
  factory.release = undefined;
  vi.restoreAllMocks();
});

test('a cancelled tools/call releases the session while its identity factory stalls, and the late answer dispatches nothing', async () => {
  factory.stalled = true;
  let dispatched = false;
  vi.spyOn(daemonClient, 'createEnsuredDaemonTransport').mockReturnValue(async () => {
    dispatched = true;
    return { ok: true, data: {} };
  });
  const writes: unknown[] = [];
  const session = createMcpStdioSession({
    handlePayload: createMcpPayloadHandler({ structured: false }),
    write: (message) => writes.push(message),
  });

  session.receive(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'devices', arguments: {} },
    })}\n`,
  );
  await vi.waitFor(() => assert.equal(factory.started, true));
  session.receive(
    `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 41 },
    })}\n`,
  );
  // The shutdown completes while the factory is still stalled: the cancelled call released the queue.
  await session.end();
  factory.release?.();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(dispatched, false, 'the late factory answer dispatched no daemon request');
  assert.deepEqual(writes, [], 'the cancelled call wrote no response');
});
