import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { createAgentDeviceClient } from '../index.ts';

const { order } = vi.hoisted(() => ({ order: [] as string[] }));

// The real resolver is platform-gated and home-bound; this suite pins the SDK entry's bind shape,
// and the resolution rules live in the plugin-sync suite.
vi.mock('@agent-device/plugins/plugin-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/plugins/plugin-sync')>();
  return {
    ...actual,
    bindDaemonIdentityReader: vi.fn(async () => {
      order.push('bind');
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  order.length = 0;
});

// The review's rule on the SDK route: the client's first daemon request binds the installed
// reader before it reaches the transport, and the process binds once.
test('the SDK client binds the identity reader before its first daemon request, once', async () => {
  const host = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } });
  const client = createAgentDeviceClient(
    {},
    {
      host,
      transport: async () => {
        order.push('send');
        return { ok: true, data: {} };
      },
    },
  );

  await client.sessions.list();
  await client.sessions.list();

  const { bindDaemonIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  assert.deepEqual(order, ['bind', 'send', 'send']);
  assert.equal(vi.mocked(bindDaemonIdentityReader).mock.calls.length, 1);
  assert.equal(vi.mocked(bindDaemonIdentityReader).mock.calls[0]?.[0], host.env);
});