import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { createAgentDeviceClient } from '../index.ts';

const { order } = vi.hoisted(() => ({ order: [] as string[] }));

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
