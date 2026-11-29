import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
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
  await assert.rejects(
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
    { details: { reason: 'cloud_invalid_origin' } },
  );
});

test.each([{}, { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' }])(
  'cloud refresh refuses a non-loopback plaintext issuer before exchange (%j)',
  async (env) => {
    await assert.rejects(
      resolveRemoteAuth({
        command: 'snapshot',
        flags,
        stateDir: storeSession('http://issuer.example.test'),
        allowInteractiveLogin: false,
        env,
        io: { fetch: async () => assert.fail('unexpected cloud request') },
      }),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'cloud_invalid_origin');
        return true;
      },
    );
  },
);

test('hosted access refuses a non-loopback plaintext API key origin', async () => {
  await assert.rejects(
    resolveHostedCloudAccess({
      stateDir: mkdtempForTestSync('agent-device-cloud-transport-hosted-'),
      env: {
        AGENT_DEVICE_CLOUD_BASE_URL: 'http://hosted.example.test',
        AGENT_DEVICE_CLOUD_API_KEY: 'adc_live_secret',
      },
    }),
    { details: { reason: 'cloud_invalid_origin' } },
  );
});
