import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import * as hostKitFile from '@agent-device/host-kit/file';
import { readCliSession, writeCliSession } from '../../auth-session.ts';
import { mkdtempForTestSync } from '@agent-device/test-kit';

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function writeStoredCliSession(
  stateDir: string,
  overrides: Partial<Parameters<typeof writeCliSession>[0]['session']> = {},
) {
  writeCliSession({
    stateDir,
    session: {
      version: 2,
      id: 'cli-1',
      cloudBaseUrl: 'https://cloud.example.test',
      refreshCredential: 'refresh-credential',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    },
  });
}

test('auth with no subcommand renders an unauthenticated status', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-status-');
  const result = await runCliCapture(['auth', '--state-dir', stateDir]);

  assert.equal(result.code, null);
  assert.equal(result.stdout, 'Not authenticated.\n');
});

test('auth status renders every stored session field', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-status-full-');
  writeStoredCliSession(stateDir, {
    id: 'cli-42',
    workspaceId: 'ws-7',
    accountId: 'acct-9',
    expiresAt: '2020-01-01T00:00:00.000Z',
  });

  const result = await runCliCapture(['auth', 'status', '--state-dir', stateDir]);

  assert.equal(result.code, null);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'Authenticated with cloud CLI session.',
    'cloud=https://cloud.example.test',
    'session=cli-42',
    'workspace=ws-7',
    'account=acct-9',
    'expiresAt=2020-01-01T00:00:00.000Z',
    'status=expired',
  ]);
});

test('auth status omits optional fields a minimal session does not carry', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-status-minimal-');
  writeStoredCliSession(stateDir);

  const result = await runCliCapture(['auth', 'status', '--state-dir', stateDir]);

  assert.equal(result.code, null);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'Authenticated with cloud CLI session.',
    'cloud=https://cloud.example.test',
    'session=cli-1',
  ]);
});

test('auth login completes a device-code flow and stores the CLI session', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-');
  const requestUrls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      requestUrls.push(url.pathname);
      if (url.pathname === '/api/control-plane/device-auth/start') {
        return new Response(
          JSON.stringify({
            deviceCode: 'device-code-1',
            userCode: 'ABCD-1234',
            verificationUri: 'https://cloud.example.test/login',
            interval: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return jsonResponse({
        status: 'approved',
        accessToken: 'access-token-1',
        // Both far future: a login whose approved token is still live asks for nothing, so start
        // and poll are the only calls.
        expiresAt: '2099-01-01T00:00:00.000Z',
        cliSession: {
          id: 'cli-7',
          refreshCredential: 'refresh-credential-7',
          workspaceId: 'ws-7',
          accountId: 'acct-7',
          expiresAt: '2099-06-01T00:00:00.000Z',
        },
      });
    }),
  );

  const previousStdinIsTTY = process.stdin.isTTY;
  const previousStdoutIsTTY = process.stdout.isTTY;
  (process.stdin as { isTTY?: boolean }).isTTY = true;
  (process.stdout as { isTTY?: boolean }).isTTY = true;
  try {
    const result = await runCliCapture(['auth', 'login', '--state-dir', stateDir], {
      env: {
        AGENT_DEVICE_CLOUD_BASE_URL: 'https://cloud.example.test',
        // A remote shell with interactive TTYs takes the device-code branch,
        // which prints the URL instead of launching a browser.
        SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22',
        CI: undefined,
        GITHUB_ACTIONS: undefined,
        BUILDKITE: undefined,
      },
    });

    assert.equal(result.code, null);
    assert.equal(result.stdout, 'Authenticated with cloud CLI session.\n');
    assert.match(result.stderr, /Open this URL on your machine/);
    assert.deepEqual(requestUrls, [
      '/api/control-plane/device-auth/start',
      '/api/control-plane/device-auth/poll',
    ]);
    const stored = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'auth', 'cli-session.json'), 'utf8'),
    ) as { id: string; workspaceId?: string };
    assert.equal(stored.id, 'cli-7');
    assert.equal(stored.workspaceId, 'ws-7');
  } finally {
    (process.stdin as { isTTY?: boolean }).isTTY = previousStdinIsTTY;
    (process.stdout as { isTTY?: boolean }).isTTY = previousStdoutIsTTY;
  }
});

test('auth login exchanges an approved access token that already expired for a live one', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-expired-token-');
  const requestUrls: string[] = [];
  let sentCredential: unknown;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      requestUrls.push(url.pathname);
      if (url.pathname === '/api/control-plane/cli-session/refresh') {
        sentCredential = JSON.parse(String(init?.body)).refreshCredential;
        // No token expiry, so a login that reported one here would be reporting the expired
        // approval's. The session expiry it slides is a third date.
        return jsonResponse({
          accessToken: 'access-token-live',
          refreshCredential: 'refresh-credential-9',
          cliSession: { expiresAt: '2099-12-24T00:00:00.000Z' },
        });
      }
      if (url.pathname === '/api/control-plane/device-auth/start') {
        return jsonResponse({
          deviceCode: 'device-code-1',
          userCode: 'ABCD-1234',
          verificationUri: 'https://cloud.example.test/login',
          interval: 1,
        });
      }
      return jsonResponse({
        status: 'approved',
        accessToken: 'access-token-expired',
        // Past, against any clock this run happens on: the token the login must not hand back.
        expiresAt: '2001-01-01T00:00:00.000Z',
        cliSession: {
          id: 'cli-8',
          refreshCredential: 'refresh-credential-8',
          // Far future: the saved session stays usable, which is what lets the exchange run.
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      });
    }),
  );

  const previousStdinIsTTY = process.stdin.isTTY;
  const previousStdoutIsTTY = process.stdout.isTTY;
  (process.stdin as { isTTY?: boolean }).isTTY = true;
  (process.stdout as { isTTY?: boolean }).isTTY = true;
  try {
    const result = await runCliCapture(['auth', 'login', '--state-dir', stateDir, '--json'], {
      env: {
        AGENT_DEVICE_CLOUD_BASE_URL: 'https://cloud.example.test',
        SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22',
        CI: undefined,
        GITHUB_ACTIONS: undefined,
        BUILDKITE: undefined,
      },
    });

    assert.equal(result.code, null);
    const data = JSON.parse(result.stdout).data as {
      agentTokenExpiresAt?: string;
      expiresAt?: string;
      sessionId?: string;
    };
    // The exchange answered without a token expiry, so none is reported: the expired approval's is
    // not reused for a token that is not expired.
    assert.equal(data.agentTokenExpiresAt, undefined);
    // The session reported is the record the exchange left in the file, expiry and all.
    assert.equal(data.expiresAt, '2099-12-24T00:00:00.000Z');
    assert.equal(data.sessionId, 'cli-8');
    assert.deepEqual(requestUrls, [
      '/api/control-plane/device-auth/start',
      '/api/control-plane/device-auth/poll',
      '/api/control-plane/cli-session/refresh',
    ]);
    assert.equal(sentCredential, 'refresh-credential-8');
    const stored = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'auth', 'cli-session.json'), 'utf8'),
    ) as { expiresAt?: string; refreshCredential?: string };
    assert.equal(stored.refreshCredential, 'refresh-credential-9');
    assert.equal(stored.expiresAt, '2099-12-24T00:00:00.000Z');
  } finally {
    (process.stdin as { isTTY?: boolean }).isTTY = previousStdinIsTTY;
    (process.stdout as { isTTY?: boolean }).isTTY = previousStdoutIsTTY;
  }
});

/**
 * The approved session is saved before its already-expired access token is exchanged, so a refresh
 * that fails transiently cannot take the login back: the command prints the session, and the next
 * command refreshes it.
 */
test('auth login succeeds when the exchange of its expired approval token gets 503', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-503-');
  const requestPaths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      requestPaths.push(url.pathname);
      if (url.pathname === '/api/control-plane/device-auth/start') {
        return jsonResponse({
          deviceCode: 'device-code-1',
          userCode: 'ABCD-1234',
          verificationUri: 'https://cloud.example.test/login',
          interval: 1,
        });
      }
      if (url.pathname === '/api/control-plane/device-auth/poll') {
        return jsonResponse({
          status: 'approved',
          accessToken: 'access-token-expired',
          // Past on any clock this run happens on, so the login has to exchange this token.
          expiresAt: '2001-01-01T00:00:00.000Z',
          cliSession: {
            id: 'cli-9',
            refreshCredential: 'refresh-credential-9',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        });
      }
      return new Response('<html>unavailable</html>', { status: 503 });
    }),
  );

  const previousStdinIsTTY = process.stdin.isTTY;
  const previousStdoutIsTTY = process.stdout.isTTY;
  (process.stdin as { isTTY?: boolean }).isTTY = true;
  (process.stdout as { isTTY?: boolean }).isTTY = true;
  try {
    const result = await runCliCapture(['auth', 'login', '--state-dir', stateDir, '--json'], {
      env: {
        AGENT_DEVICE_CLOUD_BASE_URL: 'https://cloud.example.test',
        SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22',
        CI: undefined,
        GITHUB_ACTIONS: undefined,
        BUILDKITE: undefined,
      },
    });

    assert.equal(result.code, null);
    const data = JSON.parse(result.stdout).data as {
      authenticated?: boolean;
      sessionId?: string;
      expiresAt?: string;
      agentTokenExpiresAt?: string;
    };
    assert.equal(data.authenticated, true);
    assert.equal(data.sessionId, 'cli-9');
    assert.equal(data.expiresAt, '2099-01-01T00:00:00.000Z');
    // The exchange never answered, so no token expiry is reported.
    assert.equal(data.agentTokenExpiresAt, undefined);
    assert.match(result.stderr, /could not be exchanged for a live access token/);
    assert.deepEqual(requestPaths, [
      '/api/control-plane/device-auth/start',
      '/api/control-plane/device-auth/poll',
      '/api/control-plane/cli-session/refresh',
    ]);
    // The session the login saved is what `auth status` will show.
    const stored = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'auth', 'cli-session.json'), 'utf8'),
    ) as { id?: string; refreshCredential?: string };
    assert.equal(stored.id, 'cli-9');
    assert.equal(stored.refreshCredential, 'refresh-credential-9');
  } finally {
    (process.stdin as { isTTY?: boolean }).isTTY = previousStdinIsTTY;
    (process.stdout as { isTTY?: boolean }).isTTY = previousStdoutIsTTY;
  }
});

const NON_INTERACTIVE_ENV = {
  AGENT_DEVICE_CLOUD_BASE_URL: 'https://cloud.example.test',
  CI: 'true',
};

function stubRefresh(answer: () => Response | Promise<Response>) {
  const paths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | RequestInfo) => {
      paths.push(new URL(String(input)).pathname);
      return await answer();
    }),
  );
  return paths;
}

test('auth login in a non-interactive shell reports a session the cloud accepts and exits 0', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-existing-');
  writeStoredCliSession(stateDir, { accountId: 'acct-9', expiresAt: '2099-01-01T00:00:00.000Z' });
  const paths = stubRefresh(() =>
    jsonResponse({ accessToken: 'access-token-live', expiresAt: '2099-01-01T00:00:00.000Z' }),
  );

  const text = await runCliCapture(['auth', 'login', '--state-dir', stateDir], {
    env: NON_INTERACTIVE_ENV,
  });
  assert.equal(text.code, null);
  assert.equal(
    text.stdout,
    'Already authenticated with cloud CLI session for account acct-9.\nRun agent-device auth login --force to sign in again.\n',
  );
  const json = await runCliCapture(['auth', 'login', '--state-dir', stateDir, '--json'], {
    env: NON_INTERACTIVE_ENV,
  });
  assert.equal(json.code, null);
  const { data } = JSON.parse(json.stdout);
  assert.deepEqual(
    { alreadyAuthenticated: data.alreadyAuthenticated, accountId: data.accountId },
    { alreadyAuthenticated: true, accountId: 'acct-9' },
  );
  assert.deepEqual(paths, [
    '/api/control-plane/cli-session/refresh',
    '/api/control-plane/cli-session/refresh',
  ]);
});

test.each([
  ['a 401', () => new Response('{}', { status: 401 })],
  ['a 403', () => new Response('{}', { status: 403 })],
  ['a revocation', () => jsonResponse({ status: 'revoked' })],
])('auth login treats %s from the cloud as no session', async (_, answer) => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-revoked-');
  writeStoredCliSession(stateDir, { expiresAt: '2099-01-01T00:00:00.000Z' });
  stubRefresh(answer);
  const result = await runCliCapture(['auth', 'login', '--state-dir', stateDir], {
    env: NON_INTERACTIVE_ENV,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /cannot perform interactive login in CI/);
  assert.doesNotMatch(result.stdout, /Already authenticated/);
});

test('auth login says a session it cannot verify was not verified', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-offline-');
  writeStoredCliSession(stateDir, { expiresAt: '2099-01-01T00:00:00.000Z' });
  stubRefresh(() => {
    throw new TypeError('fetch failed');
  });
  const result = await runCliCapture(['auth', 'login', '--state-dir', stateDir, '--json'], {
    env: NON_INTERACTIVE_ENV,
  });
  assert.equal(result.code, 1);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.message, 'The stored cloud CLI session could not be verified.');
  assert.equal(error.details.reason, 'cli_session_unverified');
});

test.each([
  ['--force', { expiresAt: '2099-01-01T00:00:00.000Z' }, ['--force']],
  ['an expired session', { expiresAt: '2001-01-01T00:00:00.000Z' }, []],
  ['another cloud origin', { cloudBaseUrl: 'https://other.example.test' }, []],
] as const)('auth login with %s still needs an interactive login', async (_, session, extra) => {
  const stateDir = mkdtempForTestSync('agent-device-auth-login-relogin-');
  writeStoredCliSession(stateDir, session);
  const result = await runCliCapture(['auth', 'login', '--state-dir', stateDir, ...extra], {
    env: NON_INTERACTIVE_ENV,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /cannot perform interactive login in CI/);
});

const logoutProgress =
  'Local login removed. Ending the cloud session and devices booked with it. If interrupted, revoke the session in the cloud dashboard.\n';
const logoutEnded = 'Removed the local login. The cloud session has ended.\n';
const logoutLocal =
  'Removed the local login, but could not end the cloud session. Revoke it in the cloud dashboard.\n';

test('auth logout removes and unlocks before refreshing and deleting only at the saved issuer', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-logout-');
  writeStoredCliSession(stateDir);
  const file = path.join(stateDir, 'auth', 'cli-session.json');
  const request = vi.fn(async (_url: URL, init: RequestInit) => {
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(`${file}.lock`), false);
    return init.method === 'POST'
      ? jsonResponse({ accessToken: 'secret-token' })
      : jsonResponse({ revoked: true });
  });
  vi.stubGlobal('fetch', request);
  const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir, '--json'], {
    env: { AGENT_DEVICE_CLOUD_BASE_URL: 'https://other.example.test' },
  });
  assert.equal(result.code, null);
  assert.deepEqual(JSON.parse(result.stdout).data, {
    authenticated: false,
    removed: true,
    cloudSessionEnded: true,
  });
  assert.equal(result.stderr, logoutProgress);
  assert.deepEqual(
    request.mock.calls.map(([url, init]) => [url.href, init.method, init.redirect]),
    [
      ['https://cloud.example.test/api/control-plane/cli-session/refresh', 'POST', 'manual'],
      ['https://cloud.example.test/v1/cli-session', 'DELETE', 'manual'],
    ],
  );
  const refresh = request.mock.calls[0]![1];
  const revoke = request.mock.calls[1]![1];
  assert.deepEqual(JSON.parse(String(refresh.body)), { refreshCredential: 'refresh-credential' });
  assert.equal(new Headers(revoke.headers).get('authorization'), 'Bearer secret-token');
  assert.ok(refresh.signal);
  assert.equal(refresh.signal, revoke.signal);
  assert.equal(fs.existsSync(file), false);
});

test.each([{ status: 'ok' }, { error: '' }])(
  'auth logout sends DELETE with a token and refresh metadata %j',
  async (metadata) => {
    const stateDir = mkdtempForTestSync('agent-device-auth-token-');
    writeStoredCliSession(stateDir);
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ...metadata, accessToken: 'secret-token' }))
      .mockResolvedValueOnce(jsonResponse({ revoked: true }));
    vi.stubGlobal('fetch', request);
    const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);
    assert.equal(result.stdout, logoutEnded);
    assert.equal(request.mock.calls[1]![1].method, 'DELETE');
  },
);

test.each([
  ['revoked', true, 401],
  ['expired', true, 401],
  ['invalid', false, 401],
  ['revoked', true, 200],
  ['expired', true, 200],
  ['invalid', false, 200],
  ['access_refused', false, 200],
] as const)(
  'auth logout skips DELETE when refresh reports %s (ended %s, HTTP %i)',
  async (status, ended, code) => {
    const stateDir = mkdtempForTestSync('agent-device-auth-ended-');
    writeStoredCliSession(stateDir);
    const request = vi.fn(async () =>
      Response.json(
        {
          ...(code === 200 ? { status } : { status: 'denied', error: status }),
          ...(ended ? { accessToken: 'secret-token' } : {}),
        },
        { status: code },
      ),
    );
    vi.stubGlobal('fetch', request);
    const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);
    assert.equal(result.code, null);
    assert.equal(result.stdout, ended ? logoutEnded : logoutLocal);
    assert.equal(result.stderr, logoutProgress);
    assert.equal(request.mock.calls.length, 1);
    assert.equal(fs.existsSync(path.join(stateDir, 'auth', 'cli-session.json')), false);
  },
);

test.each([200, 202, 307, 404, 429, 503])(
  'auth logout needs confirmation from DELETE (%i)',
  async (status) => {
    const stateDir = mkdtempForTestSync('agent-device-auth-delete-');
    writeStoredCliSession(stateDir);
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: 'secret-token' }))
      .mockResolvedValueOnce(
        Response.json(
          { revoked: status !== 200, message: 'secret-token refresh-credential' },
          { status, headers: { location: '/elsewhere' } },
        ),
      );
    vi.stubGlobal('fetch', request);
    const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);
    assert.equal(result.code, null);
    assert.equal(result.stdout, logoutLocal);
    assert.equal(result.stderr, logoutProgress);
    assert.equal(request.mock.calls.length, 2);
    assert.equal(fs.existsSync(path.join(stateDir, 'auth', 'cli-session.json')), false);
  },
);

test('auth logout stops on the shared five-second deadline', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-timeout-');
  writeStoredCliSession(stateDir);
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  try {
    const request = vi.fn(async (_url: URL, init: RequestInit) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return jsonResponse({ accessToken: 'secret-token' });
    });
    vi.stubGlobal('fetch', request);
    const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);
    assert.equal(result.code, null);
    assert.equal(result.stdout, logoutLocal);
    assert.equal(result.stderr, logoutProgress);
    assert.equal(request.mock.calls.length, 1);
    assert.deepEqual(timeout.mock.calls, [[5_000]]);
    assert.equal(fs.existsSync(path.join(stateDir, 'auth', 'cli-session.json')), false);
  } finally {
    timeout.mockRestore();
  }
});

test.each(['offline', 'unverified', 'unreadable', 'insecure', 'redirect'])(
  'auth logout keeps local removal on %s',
  async (scenario) => {
    const stateDir = mkdtempForTestSync('agent-device-auth-local-');
    const file = path.join(stateDir, 'auth', 'cli-session.json');
    writeStoredCliSession(
      stateDir,
      scenario === 'insecure' ? { cloudBaseUrl: 'http://cloud.example.test' } : {},
    );
    if (scenario === 'unreadable') fs.writeFileSync(file, '{');
    if (scenario === 'unverified') {
      fs.writeFileSync(
        file,
        JSON.stringify({ version: 1, refreshCredential: 'refresh-credential' }),
      );
    }
    const request = vi.fn(async () => {
      if (scenario === 'redirect')
        return Response.redirect('https://cloud.example.test/other', 307);
      throw new Error('offline refresh-credential');
    });
    vi.stubGlobal('fetch', request);
    const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);
    assert.equal(result.code, null);
    assert.equal(result.stdout, logoutLocal);
    const localOnly = ['unverified', 'unreadable', 'insecure'].includes(scenario);
    assert.equal(result.stderr, localOnly ? '' : logoutProgress);
    assert.equal(request.mock.calls.length, localOnly ? 0 : 1);
    assert.equal(fs.existsSync(file), false);
  },
);

test('auth logout gives JSON callers a dashboard hint on an unconfirmed logout', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-hint-');
  writeStoredCliSession(stateDir);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('secret-token')));
  const result = await runCliCapture(['auth', 'logout', '--json', '--state-dir', stateDir]);
  assert.equal(result.code, null);
  assert.equal(result.stderr, logoutProgress);
  assert.deepEqual(JSON.parse(result.stdout).data, {
    authenticated: false,
    removed: true,
    cloudSessionEnded: false,
    hint: 'Revoke the session in the cloud dashboard.',
  });
  assert.equal(readCliSession({ stateDir }), null);
});

test.each(['issuer', 'id', 'unverified', 'unreadable', 'rotation'])(
  'auth logout rechecks the login after waiting for the lock (%s)',
  async (change) => {
    const stateDir = mkdtempForTestSync('agent-device-auth-race-');
    writeStoredCliSession(stateDir);
    const file = path.join(stateDir, 'auth', 'cli-session.json');
    if (change === 'unreadable') fs.writeFileSync(file, '{');
    if (change === 'unverified')
      fs.writeFileSync(file, JSON.stringify({ version: 1, refreshCredential: 'old' }));
    const acquire = vi.spyOn(hostKitFile, 'acquireProcessLock').mockImplementationOnce(async () => {
      writeStoredCliSession(stateDir, {
        ...(change === 'issuer' ? { cloudBaseUrl: 'https://other.example.test' } : {}),
        ...(change === 'id' ? { id: 'replacement' } : {}),
        refreshCredential: 'new-credential',
      });
      return async () => undefined;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: 'access' }))
      .mockResolvedValueOnce(jsonResponse({ revoked: true }));
    vi.stubGlobal('fetch', request);
    try {
      const result = await runCliCapture([
        'auth',
        'logout',
        '--state-dir',
        stateDir,
        ...(change === 'issuer' ? ['--json'] : []),
      ]);
      assert.equal(result.code, null);
      if (change === 'rotation') {
        assert.equal(result.stdout, logoutEnded);
        assert.equal(result.stderr, logoutProgress);
        assert.equal(request.mock.calls.length, 2);
        assert.deepEqual(JSON.parse(request.mock.calls[0]![1].body), {
          refreshCredential: 'new-credential',
        });
        assert.equal(fs.existsSync(file), false);
      } else {
        if (change === 'issuer') {
          assert.deepEqual(JSON.parse(result.stdout).data, {
            authenticated: true,
            removed: false,
            cloudSessionEnded: false,
            changed: true,
          });
        } else {
          assert.equal(result.stdout, 'The stored login changed. Logout skipped.\n');
        }
        assert.equal(result.stderr, '');
        assert.equal(request.mock.calls.length, 0);
        assert.equal(readCliSession({ stateDir })?.refreshCredential, 'new-credential');
      }
    } finally {
      acquire.mockRestore();
    }
  },
);

test('auth logout without a stored session reports nothing to remove', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-logout-none-');
  const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);

  assert.equal(result.code, null);
  assert.equal(result.stdout, 'No stored cloud CLI session.\n');
});

test('auth rejects a subcommand outside status, login, and logout', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-invalid-');
  const result = await runCliCapture(['auth', 'rotate', '--state-dir', stateDir]);

  assert.equal(result.code, 1);
  assert.match(result.stderr, /INVALID_ARGS/);
  assert.match(result.stderr, /auth accepts only: status, login, logout/);
});

test('auth refuses --remote-config as unsupported without reading the profile', async () => {
  const workspace = mkdtempForTestSync('agent-device-auth-remote-config-');
  const stateDir = path.join(workspace, 'state');
  const okProfile = path.join(workspace, 'ok.json');
  const badProfile = path.join(workspace, 'bad.json');
  const missingProfile = path.join(workspace, 'missing.json');
  fs.writeFileSync(okProfile, JSON.stringify({ daemonBaseUrl: 'https://daemon.example' }));
  fs.writeFileSync(badProfile, '{not-json');

  for (const argv of [
    ['auth', 'status', '--state-dir', stateDir, '--remote-config', okProfile, '--json'],
    ['auth', 'status', '--state-dir', stateDir, '--remote-config', badProfile, '--json'],
    ['auth', 'status', '--state-dir', stateDir, '--remote-config', missingProfile, '--json'],
    ['auth', 'login', '--state-dir', stateDir, '--remote-config', okProfile, '--json'],
  ]) {
    const result = await runCliCapture(argv);
    assert.equal(result.code, 1, result.stdout);
    const error = JSON.parse(result.stdout).error;
    assert.equal(error.code, 'INVALID_ARGS');
    assert.match(error.message, /Flag --remote-config is not supported for command auth\./);
  }

  const help = await runCliCapture(['help', 'auth']);
  assert.equal(help.code, 0);
  assert.doesNotMatch(help.stdout, /--remote-config/);
});
