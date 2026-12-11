import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import { writeCliSession } from '../../auth-session.ts';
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

test('auth logout removes a stored session and reports it', async () => {
  const stateDir = mkdtempForTestSync('agent-device-auth-logout-removed-');
  writeStoredCliSession(stateDir);

  const result = await runCliCapture(['auth', 'logout', '--state-dir', stateDir]);

  assert.equal(result.code, null);
  assert.equal(result.stdout, 'Removed stored cloud CLI session.\n');
  assert.equal(fs.existsSync(path.join(stateDir, 'auth', 'cli-session.json')), false);
});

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
