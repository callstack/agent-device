import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi } from 'vitest';
import * as hostKitFile from '@agent-device/host-kit/file';
import { AppError } from '@agent-device/kernel/errors';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { readCliSession, resolveCliSessionPath, writeCliSession } from '../auth-session.ts';
import { readReusableCliSession } from '../auth-session-reuse.ts';

const cloudBaseUrl = 'https://cloud.example.test';
const env = { AGENT_DEVICE_CLOUD_BASE_URL: cloudBaseUrl };
const flags = { json: false, help: false, version: false };

afterEach(() => vi.restoreAllMocks());

function storedSession(stateDir: string, id = 'cli-1') {
  writeCliSession({
    stateDir,
    session: {
      version: 2,
      id,
      cloudBaseUrl,
      accountId: 'acct-1',
      workspaceId: 'ws-1',
      refreshCredential: 'refresh-old',
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
}

function refreshAnswer(body: unknown, beforeAnswer?: () => void) {
  return {
    fetch: async () => {
      beforeAnswer?.();
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

test('the reused session is the one the cloud accepted, not a file another command wrote after', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-');
  storedSession(stateDir);
  const reused = await readReusableCliSession({
    stateDir,
    env,
    flags,
    // A forced login elsewhere replaces the file while the exchange is in flight.
    io: refreshAnswer({ accessToken: 'access-live', expiresAt: '2099-01-01T00:00:00.000Z' }, () =>
      storedSession(stateDir, 'cli-other'),
    ),
  });
  assert.equal(reused?.sessionId, 'cli-1');
  assert.equal(reused?.accountId, 'acct-1');
  assert.equal(reused?.workspaceId, 'ws-1');
});

test('a rotated credential that cannot be saved fails auth login with a forced-login hint', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-unsaved-');
  storedSession(stateDir);
  const sessionPath = resolveCliSessionPath(stateDir);
  const realPublish = hostKitFile.publishFileSync;
  vi.spyOn(hostKitFile, 'publishFileSync').mockImplementation((options) => {
    if (options.destination === sessionPath) throw new Error('ENOSPC');
    return realPublish(options);
  });
  await assert.rejects(
    readReusableCliSession({
      stateDir,
      env,
      flags,
      io: {
        ...refreshAnswer({ accessToken: 'access-live', refreshCredential: 'refresh-new' }),
        stderr: { write: () => true },
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'cli_session_renewal_unsaved');
      assert.match(String(error.details?.hint), /auth login --force/);
      return true;
    },
  );
  assert.equal(readCliSession({ stateDir })?.refreshCredential, 'refresh-old');
});

test('a rotation for a session a logout removed mid-exchange is not reported as signed in', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-logout-');
  storedSession(stateDir);
  await assert.rejects(
    readReusableCliSession({
      stateDir,
      env,
      flags,
      io: refreshAnswer({ accessToken: 'access-live', refreshCredential: 'refresh-new' }, () =>
        fs.rmSync(resolveCliSessionPath(stateDir)),
      ),
    }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'cli_session_renewal_unsaved',
  );
});
