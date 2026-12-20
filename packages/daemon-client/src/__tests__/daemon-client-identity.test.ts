import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';

const { order } = vi.hoisted(() => ({ order: [] as string[] }));

// The real resolver is platform-gated and home-bound; this suite pins the bind's process shape,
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
  // The process bind is memoised for the life of the module instance: every test gets a fresh one.
  vi.resetModules();
  order.length = 0;
});

test('the first request binds the reader once and every later request shares it', async () => {
  const { bindProcessIdentityReader } = await import('../daemon-client-identity.ts');
  const { bindDaemonIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  const first = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/first-home' } });
  const second = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/second-home' } });
  await Promise.all([bindProcessIdentityReader(first), bindProcessIdentityReader(first)]);
  await bindProcessIdentityReader(second);
  assert.equal(vi.mocked(bindDaemonIdentityReader).mock.calls.length, 1);
  assert.equal(vi.mocked(bindDaemonIdentityReader).mock.calls[0]?.[0], first.env);
});