import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import * as hostKitFile from '@agent-device/host-kit/file';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { loginWithDeviceAuth, resolveRemoteAuth, writeCliSession } from '../auth-session.ts';
import { CLI_SESSION_FORMAT_VERSION } from '../cli-session-format.ts';
import { resolveHostedCloudAccess } from '../connection/cloud-access.ts';

const flags = {
  json: false,
  help: false,
  version: false,
  daemonBaseUrl: 'https://bridge.agent-device.dev',
};

function storeSession(cloudBaseUrl: string): string {
  const stateDir = mkdtempForTestSync('agent-device-cloud-transport-');
  writeCliSession({
    stateDir,
    session: {
      version: CLI_SESSION_FORMAT_VERSION,
      id: 'session-1',
      cloudBaseUrl,
      refreshCredential: 'adc_refresh_secret',
      createdAt: new Date().toISOString(),
    },
  });
  return stateDir;
}

test('cloud login refuses plaintext outside loopback before its first request', async () => {
  await expect(
    loginWithDeviceAuth({
      stateDir: mkdtempForTestSync('agent-device-cloud-transport-login-'),
      flags,
      env: { AGENT_DEVICE_CLOUD_BASE_URL: 'http://login.example.test' },
      io: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        stderr: { write: () => true },
        openBrowser: async () => {},
        fetch: async () => assert.fail('unexpected cloud request'),
      },
    }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    details: { reason: 'insecure_credential_transport', origin: 'http://login.example.test' },
  });
});

test('cloud refresh refuses a non-loopback plaintext issuer before locking or exchange', async () => {
  const fetch = vi.fn();
  const acquire = vi.spyOn(hostKitFile, 'acquireProcessLock');
  try {
    await expect(
      resolveRemoteAuth({
        command: 'snapshot',
        flags,
        stateDir: storeSession('http://issuer.example.test'),
        allowInteractiveLogin: false,
        env: {},
        io: { fetch },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'insecure_credential_transport', origin: 'http://issuer.example.test' },
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    acquire.mockRestore();
  }
});

test.each([
  ['https://issuer.example.test', {}],
  ['http://127.0.0.1:4310', {}],
  ['http://issuer.example.test', { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' }],
])('cloud refresh admits %s with the sending host environment', async (issuer, env) => {
  const fetch = vi.fn(async () => Response.json({ accessToken: 'adc_access_token' }));
  await resolveRemoteAuth({
    command: 'snapshot',
    flags,
    stateDir: storeSession(issuer),
    allowInteractiveLogin: false,
    env,
    io: { fetch },
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    new URL('/api/control-plane/cli-session/refresh', issuer),
    expect.objectContaining({ method: 'POST' }),
  );
});

test('hosted access refuses a non-loopback plaintext API key origin', async () => {
  await expect(
    resolveHostedCloudAccess({
      stateDir: mkdtempForTestSync('agent-device-cloud-transport-hosted-'),
      env: {
        AGENT_DEVICE_CLOUD_BASE_URL: 'http://hosted.example.test',
        AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'http://hosted.example.test',
        AGENT_DEVICE_CLOUD_API_KEY: 'adc_live_secret',
      },
    }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    details: { reason: 'insecure_credential_transport', origin: 'http://hosted.example.test' },
  });
});
