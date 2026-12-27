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

function refreshSequence(answers: Array<() => Response | Promise<Response>>) {
  let calls = 0;
  return {
    calls: () => calls,
    io: {
      now: () => Date.parse('2026-06-01T00:00:00.000Z'),
      fetch: async () => {
        const answer = answers[Math.min(calls, answers.length - 1)]!;
        calls += 1;
        return await answer();
      },
    },
  };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
const expiredToken = json({ accessToken: 'access-stale', expiresAt: '2026-01-01T00:00:00.000Z' });

test.each([
  ['a bare 401', json({}, 401)],
  ['a bare 403', json({}, 403)],
  ['a tokenless 200', json({})],
  ['another expired token', expiredToken],
])(
  'stored-session reuse signs in again when the retry after an expired token answers with %s',
  async (_label, retry) => {
    // The first exchange returns an expired token, so it is asked again. That expired token must not
    // be reported as a confirmed session when the retry does not confirm it.
    const stateDir = mkdtempForTestSync('agent-device-auth-reuse-retry-');
    storedSession(stateDir);
    const sequence = refreshSequence([expiredToken, retry]);
    assert.equal(
      await readReusableCliSession({ stateDir, env, flags, io: sequence.io }),
      undefined,
    );
    assert.equal(sequence.calls(), 2);
  },
);

test('stored-session reuse fails as unverified when the retry after an expired token cannot reach the cloud', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-retry-offline-');
  storedSession(stateDir);
  const sequence = refreshSequence([
    expiredToken,
    () => {
      throw new TypeError('fetch failed');
    },
  ]);
  await assert.rejects(
    readReusableCliSession({ stateDir, env, flags, io: sequence.io }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'cli_session_unverified',
  );
});

test('stored-session reuse signs in again when the rotation reports the session already expired', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-rotated-expired-');
  storedSession(stateDir);
  const sequence = refreshSequence([
    json({
      accessToken: 'access-live',
      expiresAt: '2099-01-01T00:00:00.000Z',
      refreshCredential: 'refresh-new',
      cliSession: { expiresAt: '2026-05-31T00:00:00.000Z' },
    }),
  ]);
  assert.equal(await readReusableCliSession({ stateDir, env, flags, io: sequence.io }), undefined);
});

test('stored-session reuse keeps a session the retry confirms with a live token', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-retry-live-');
  storedSession(stateDir);
  const sequence = refreshSequence([
    expiredToken,
    json({ accessToken: 'access-live', expiresAt: '2099-01-01T00:00:00.000Z' }),
  ]);
  const reused = await readReusableCliSession({ stateDir, env, flags, io: sequence.io });
  assert.equal(reused?.sessionId, 'cli-1');
});

test('stored-session reuse ignores a custom-cloud session once the override is unset', async () => {
  // A fresh auth login with no override signs in to the default cloud, so a session issued by the
  // custom cloud is not the one asked for. Nothing is sent to either cloud.
  const stateDir = mkdtempForTestSync('agent-device-auth-reuse-default-origin-');
  storedSession(stateDir);
  const sequence = refreshSequence([
    json({ accessToken: 'access-live', expiresAt: '2099-01-01T00:00:00.000Z' }),
  ]);
  assert.equal(
    await readReusableCliSession({ stateDir, env: {}, flags, io: sequence.io }),
    undefined,
  );
  assert.equal(sequence.calls(), 0);
  // The same origin with another path is still the issuer.
  const reused = await readReusableCliSession({
    stateDir,
    env: { AGENT_DEVICE_CLOUD_BASE_URL: `${cloudBaseUrl}/api` },
    flags,
    io: sequence.io,
  });
  assert.equal(reused?.sessionId, 'cli-1');
});
