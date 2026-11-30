import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { assertRemoteServesCheckedRpc } from '../index.ts';

function isTransportRefusal(error: unknown): boolean {
  const value = error as { code?: string; details?: { reason?: string } };
  return (
    value?.code === 'INVALID_ARGS' && value.details?.reason === 'insecure_credential_transport'
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('a plain http daemon off loopback is refused before the token leaves', async () => {
  const request = vi.spyOn(http, 'request').mockImplementation(() => {
    throw new Error('insecure request reached the transport');
  });

  await assert.rejects(
    assertRemoteServesCheckedRpc(
      {
        daemonBaseUrl: 'http://fleet.example.test:7777/agent-device',
        daemonAuthToken: 'remote-secret',
      },
      createTestHostEnvironment({ env: {} }),
    ),
    isTransportRefusal,
  );

  assert.equal(request.mock.calls.length, 0);
});

test.each([
  ['a loopback daemon', 'http://127.0.0.1:7777', {}],
  [
    'the override in the host environment',
    'http://overridden.example.test:7777',
    { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' },
  ],
] as const)('%s reaches the transport', async (_label, daemonBaseUrl, env) => {
  const request = vi.spyOn(http, 'request').mockImplementation(() => {
    throw new Error('stop at the socket');
  });

  await assert.rejects(
    assertRemoteServesCheckedRpc(
      { daemonBaseUrl, daemonAuthToken: 'remote-secret' },
      createTestHostEnvironment({ env }),
    ),
  );
  assert.ok(request.mock.calls.length > 0);
});
