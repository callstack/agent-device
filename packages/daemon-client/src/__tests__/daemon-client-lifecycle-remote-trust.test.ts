import http from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { assertRemoteServesCheckedRpc } from '../index.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function probeRemote(daemonBaseUrl: string, env: Record<string, string> = {}) {
  return assertRemoteServesCheckedRpc(
    { daemonBaseUrl, daemonAuthToken: 'remote-secret' },
    createTestHostEnvironment({ env }),
  );
}

test('refuses a plain http daemon off loopback before opening a connection', async () => {
  const request = vi.spyOn(http, 'request').mockImplementation(() => {
    throw new Error('unexpected socket');
  });

  await expect(probeRemote('http://refused.example.test:7777/agent-device')).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: 'Refusing to send a credential in cleartext to http://refused.example.test:7777.',
    details: { reason: 'insecure_credential_transport' },
  });
  expect(request).not.toHaveBeenCalled();
});

test.each([
  ['a loopback daemon', 'http://127.0.0.1:7777', {}],
  [
    'the override in the host environment',
    'http://overridden.example.test:7777',
    { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' },
  ],
] as const)('%s reaches the HTTP transport', async (_label, daemonBaseUrl, env) => {
  const request = vi.spyOn(http, 'request').mockImplementation(() => {
    throw new Error('stop at the socket');
  });

  await expect(probeRemote(daemonBaseUrl, env)).rejects.toThrow();
  expect(request).toHaveBeenCalled();
});
