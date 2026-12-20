import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { resolveDarwinIdentityReader } from '@agent-device/plugins/plugin-sync';
import { createAgentDeviceClient } from '../index.ts';

const { order, gate } = vi.hoisted(() => ({
  order: [] as string[],
  gate: { release: undefined as (() => void) | undefined },
}));

// The store's real resolver is platform-gated and home-bound; this suite pins when the client's
// own resolver reaches it, and the scope's read answers live in the daemon-client suite.
vi.mock('@agent-device/daemon-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/daemon-client')>();
  return {
    ...actual,
    createDaemonTransport: vi.fn(() => async () => {
      order.push('send');
      return { ok: true, data: {} };
    }),
  };
});
vi.mock('@agent-device/plugins/plugin-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/plugins/plugin-sync')>();
  return {
    ...actual,
    resolveDarwinIdentityReader: vi.fn(async () => {
      order.push('resolve');
      return undefined;
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  order.length = 0;
  gate.release = undefined;
});

// The review's rule on the SDK route: the client resolves its own home before its first local
// request — once — and never loads the plugin for a remote request or an embedder's transport.
test('the SDK client resolves its own home before its first local request, once', async () => {
  const host = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } });
  const client = createAgentDeviceClient({}, { host });

  await client.sessions.list();
  await client.sessions.list();

  assert.deepEqual(order, ['resolve', 'send', 'send']);
});

test('a remote request never loads the plugin', async () => {
  const host = createTestHostEnvironment({
    env: { AGENT_DEVICE_HOME: '/sdk-home', AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:9' },
  });
  const client = createAgentDeviceClient({}, { host });

  await client.sessions.list();

  assert.deepEqual(order, ['send']);
});

test("an embedder transport is the embedder's: no resolution rides it", async () => {
  const host = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } });
  const client = createAgentDeviceClient(
    {},
    {
      host,
      transport: async () => {
        order.push('custom-send');
        return { ok: true, data: {} };
      },
    },
  );

  await client.sessions.list();

  assert.deepEqual(order, ['custom-send']);
});

// The review's rule on cancellation: the caller's wait releases at cancel, and a factory that
// answers late never sends the request.
test('a request canceled during resolution never sends when the factory answers late', async () => {
  vi.mocked(resolveDarwinIdentityReader).mockImplementationOnce(async () => {
    order.push('resolve-stalled');
    await new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    return undefined;
  });
  const host = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } });
  const client = createAgentDeviceClient({}, { host });
  const controller = new AbortController();
  const rejection = client.sessions
    .list({ signal: controller.signal })
    .catch((error: unknown) => error);
  await vi.waitFor(() => assert.ok(order.includes('resolve-stalled')));

  controller.abort();
  assert.ok((await rejection) instanceof Error, 'the caller rejects with the typed cancellation');

  gate.release?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(!order.includes('send'), 'the canceled request never reached the transport');
});
