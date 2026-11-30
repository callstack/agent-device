// Cloud login, refresh and profile requests refuse cleartext before sending a credential.

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { loginWithDeviceAuth, resolveRemoteAuth, writeCliSession } from '../auth-session.ts';
import { CLI_SESSION_FORMAT_VERSION } from '../cli-session-format.ts';
import { resolveCloudConnectProfile } from '../connection/cloud-profile.ts';

const flags = {
  json: false,
  help: false,
  version: false,
  daemonBaseUrl: 'https://bridge.agent-device.dev',
};

function isTransportRefusal(error: unknown): boolean {
  const value = error as { code?: string; details?: { reason?: string } };
  return (
    value?.code === 'INVALID_ARGS' && value.details?.reason === 'insecure_credential_transport'
  );
}

/** A cloud that records requests that reach the transport. */
function recordingCloud(answer: (url: string) => unknown) {
  const atSend: string[] = [];
  const fetch = async (url: URL | RequestInfo): Promise<Response> => {
    atSend.push(String(url));
    return Response.json(answer(String(url)));
  };
  return { atSend, fetch };
}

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

test('login refuses a plain http cloud before its first request', async () => {
  const cloud = recordingCloud((url) =>
    url.endsWith('/start')
      ? {
          deviceCode: 'device-secret',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://cloud.example.test/authorize',
        }
      : {
          status: 'approved',
          accessToken: 'adc_agent_login',
          cliSession: { id: 'session-new', refreshCredential: 'adc_refresh_new' },
        },
  );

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
        fetch: cloud.fetch,
      },
    }),
    isTransportRefusal,
  );

  assert.equal(cloud.atSend.length, 0);
});

test.each([
  ['refuses', 'http://issuer.example.test', {}, false],
  [
    'admits with the override',
    'http://allowed-issuer.example.test',
    { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' },
    true,
  ],
] as const)('a refresh %s the stored plain http issuer', async (_label, issuer, env, admitted) => {
  const cloud = recordingCloud(() => ({ accessToken: 'adc_agent_fresh' }));

  const request = resolveRemoteAuth({
    command: 'snapshot',
    flags,
    stateDir: storeSession(issuer),
    allowInteractiveLogin: false,
    env,
    io: { fetch: cloud.fetch },
  });

  if (admitted) await request;
  else await assert.rejects(request, isTransportRefusal);
  assert.equal(cloud.atSend.length, admitted ? 1 : 0);
});

test('the profile request refuses before it sends the access token', async () => {
  const cloud = recordingCloud(() => ({}));

  await assert.rejects(
    resolveCloudConnectProfile({
      flags,
      stateDir: mkdtempForTestSync('agent-device-cloud-transport-profile-'),
      cwd: process.cwd(),
      env: {
        AGENT_DEVICE_CLOUD_BASE_URL: 'http://profile.example.test',
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'adc_live_secret',
      },
      fetchImpl: cloud.fetch,
    }),
    isTransportRefusal,
  );

  assert.equal(cloud.atSend.length, 0);
});
