import { afterEach, expect, test, vi } from 'vitest';
import {
  readRemoteConnectionState,
  removeRemoteConnectionState,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { removeCliSession, writeCliSession } from '../cli/auth-session.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  cloudAttachmentPath,
  cloudConnectionDir,
  readCloudConnection,
  removeCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  proxyFrontDevice,
  stubFetchWithReceipts,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

// Every entry point to a saved hosted session applies the identity rule that `disconnect` applies:
// a caller whose API key, CLI login or cloud origin differs from the booking's is refused. A
// caller with no cloud credential at all presents no identity, which keeps `disconnect --forget`
// available after a lost or rotated credential.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Env = Omit<ReturnType<typeof cloudEnv>, 'AGENT_DEVICE_CLOUD_API_KEY'> & {
  AGENT_DEVICE_CLOUD_API_KEY?: string;
};
type Booking = 'api-key' | 'login';
type Caller = 'foreign-key' | 'other-key-origin' | 'other-base-url' | 'replaced-login';

const sessions = ['cloud-qa', 'default'];
type Front = ReturnType<typeof withLeaseAllocation>;

function stubBroker(device: typeof hostedDevice = hostedDevice) {
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/cli-session/refresh')) {
      return Response.json({ accessToken: 'login-access-token' });
    }
    if (init.method === 'POST') return Response.json(device, { status: 201 });
    if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  stubFetchWithReceipts(fetchMock);
  return fetchMock;
}

function brokerCalls(fetchMock: ReturnType<typeof stubBroker>): string[] {
  return fetchMock.mock.calls
    .filter(([url]) => url.pathname.startsWith('/v1/'))
    .map(([url, init]) => `${init.method} ${url.pathname}`);
}

function storeLogin(env: Env, id: string, expiresAt?: string): void {
  writeCliSession({
    stateDir: env.AGENT_DEVICE_STATE_DIR,
    session: {
      version: 2,
      id,
      accountId: `${id}-account`,
      cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
      refreshCredential: `${id}-refresh-credential`,
      createdAt: new Date().toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
    },
  });
}

/** Books `session` as `booking` and answers the environment that owns it. */
async function book(
  session: string,
  booking: Booking,
  { device = hostedDevice, front }: { device?: typeof hostedDevice; front?: Front } = {},
) {
  const env: Env = { ...cloudEnv(), AGENT_DEVICE_SESSION: session };
  const fetchMock = stubBroker(device);
  const owner: Env =
    booking === 'login' ? { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined } : { ...env };
  if (booking === 'login') storeLogin(env, 'owner-login');
  const connected = await runCliCapture(connectArgs, { env: owner, sendToDaemon: front });
  expect(connected.code, connected.stdout).toBeNull();
  fetchMock.mockClear();
  const location = { stateDir: env.AGENT_DEVICE_STATE_DIR, session };
  return { env, owner, fetchMock, location };
}

function callerEnv(env: Env, caller: Caller): Env {
  switch (caller) {
    case 'foreign-key':
      return { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'another-account-key' };
    case 'other-key-origin':
      return {
        ...env,
        AGENT_DEVICE_CLOUD_API_KEY: 'cloud-api-test-key',
        AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'https://other-cloud.example',
      };
    case 'other-base-url':
      return {
        ...env,
        AGENT_DEVICE_CLOUD_API_KEY: 'cloud-api-test-key',
        AGENT_DEVICE_CLOUD_BASE_URL: 'https://other-cloud.example',
        AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'https://other-cloud.example',
      };
    case 'replaced-login':
      // The user signed in as another account after booking, and that login has since expired:
      // an expired login still names its account.
      storeLogin(env, 'replacement-login', new Date(Date.now() - 1000).toISOString());
      return { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined };
  }
}

const commands = [
  ['open', 'com.apple.Preferences', '--json'],
  ['connection', 'status', '--json'],
  ['disconnect', '--forget', '--json'],
];

const mismatches: Array<[Booking, Caller]> = [
  ['api-key', 'foreign-key'],
  ['api-key', 'other-key-origin'],
  ['api-key', 'other-base-url'],
  ['login', 'foreign-key'],
  ['login', 'replaced-login'],
];

test.each(sessions.flatMap((session) => mismatches.map((row) => [session, ...row] as const)))(
  'session %s booked with %s refuses a %s caller on device commands, status and forget',
  async (session, booking, caller) => {
    const { env, fetchMock, location } = await book(session, booking);
    const other = callerEnv(env, caller);
    for (const args of commands) {
      const result = await runCliCapture([...args, '--session', session], { env: other });
      const label = args.join(' ');
      expect(result.code, label).toBe(1);
      expect(JSON.parse(result.stdout).error, label).toMatchObject({
        details: { reason: 'cloud_connection_credential_mismatch' },
        hint: expect.stringMatching(
          /API key or the CLI login that booked it\. Without it, unset AGENT_DEVICE_CLOUD_API_KEY and run agent-device auth logout with the same --state-dir as this command, then continue\. To clear local state only, run agent-device disconnect --forget/,
        ),
      });
      expect(result.calls, label).toEqual([]);
      // Neither the lease, the device nor the vendor reaches another identity.
      expect(result.stdout, label).not.toContain(hostedDevice.id);
      expect(result.stdout, label).not.toContain(hostedDevice.vendor);
      expect(result.stdout, label).not.toContain(hostedDevice.attach.daemonBaseUrl);
    }
    expect(readCloudConnection(location)?.id).toBe(hostedDevice.id);
    expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(hostedDevice.id);
    expect(brokerCalls(fetchMock)).toEqual([]);
  },
);

test.each(sessions.flatMap((session) => (['api-key', 'login'] as const).map((b) => [session, b])))(
  'session %s booked with %s keeps serving the identity that booked it',
  async (session, booking) => {
    const { owner, fetchMock, location } = await book(session, booking as Booking);
    const named = (args: string[]) => [...args, '--session', session];

    const opened = await runCliCapture(named(['open', 'com.apple.Preferences', '--json']), {
      env: owner,
    });
    expect(opened.code, opened.stdout).toBeNull();
    expect(opened.calls.map(({ command, session: called }) => [command, called])).toEqual([
      ['open', session],
    ]);
    expect(opened.calls[0]?.flags?.daemonBaseUrl).toBe(hostedDevice.attach.daemonBaseUrl);

    const status = await runCliCapture(named(['connection', 'status', '--json']), { env: owner });
    expect(status.code, status.stdout).toBeNull();
    expect(JSON.parse(status.stdout).data).toMatchObject({
      session,
      cloudSessionId: hostedDevice.id,
    });

    const forgotten = await runCliCapture(named(['disconnect', '--forget', '--json']), {
      env: owner,
    });
    expect(forgotten.code, forgotten.stdout).toBeNull();
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ session, forgotten: true });
    expect(readCloudConnection(location)).toBeNull();
    expect(brokerCalls(fetchMock)).toEqual([]);
  },
);

test.each(sessions.flatMap((session) => (['api-key', 'login'] as const).map((b) => [session, b])))(
  'session %s booked with %s can be forgotten by a caller with no cloud credential',
  async (session, booking) => {
    const { env, fetchMock, location } = await book(session, booking as Booking);
    // The credential is lost or rotated: the user signed out and has no API key.
    await removeCliSession({ stateDir: env.AGENT_DEVICE_STATE_DIR });
    const bare = { AGENT_DEVICE_STATE_DIR: env.AGENT_DEVICE_STATE_DIR } as Env;

    const forgotten = await runCliCapture(
      ['disconnect', '--forget', '--session', session, '--json'],
      { env: bare },
    );
    expect(forgotten.code, forgotten.stdout).toBeNull();
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ session, forgotten: true });
    expect(readCloudConnection(location)).toBeNull();
    expect(readRemoteConnectionState(location)).toBeNull();
    expect(brokerCalls(fetchMock)).toEqual([]);
  },
);

const foreignKey = 'another-account-key';
const foreignBinding = `api-key:${createHash('sha256').update(foreignKey).digest('hex')}`;

function expire(location: { stateDir: string; session: string }): void {
  const record = readCloudConnection(location)!;
  writeCloudConnection(location, {
    ...record,
    deadlineAt: new Date(Date.now() - 1000).toISOString(),
  });
}

test.each(sessions)(
  'a foreign caller neither sweeps nor touches the expired booking of session %s',
  async (session) => {
    const { env, owner, location } = await book(session, 'api-key');
    expire(location);
    const foreign = { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey };
    for (const args of [
      ['connection', 'status', '--json'],
      ['open', 'com.apple.Preferences', '--session', session, '--json'],
    ]) {
      const result = await runCliCapture(args, { env: foreign });
      expect(fs.existsSync(cloudAttachmentPath(location)), args.join(' ')).toBe(true);
      expect(result.calls).toEqual([]);
    }
    // The identity that booked it is admitted, so its next command clears the expired booking.
    await runCliCapture(['connection', 'status', '--json'], { env: owner });
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  },
);

test.each(sessions)(
  'status for session %s admits and reports one generation, never a replacement',
  async (session) => {
    const { env, location } = await book(session, 'api-key');
    // Another identity's booking replaced the record after this state was saved.
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      generation: 'replacement-generation',
      accountBinding: foreignBinding,
    });
    const result = await runCliCapture(['connection', 'status', '--session', session, '--json'], {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey },
    });
    expect(JSON.parse(result.stdout).error.details.reason).toBe('cloud_connection_changed');
    expect(result.stdout).not.toContain(hostedDevice.id);
  },
);

test.each(sessions)(
  'without its record, session %s shows nothing and forgets only locally',
  async (session) => {
    const front = withLeaseAllocation();
    const { env, location } = await book(session, 'api-key', { device: proxyFrontDevice, front });
    const opened = await runCliCapture(
      ['open', 'com.apple.Preferences', '--session', session, '--json'],
      { env, sendToDaemon: front },
    );
    expect(opened.code, opened.stdout).toBeNull();
    removeCloudConnection(location);
    const foreign = { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey };

    const status = await runCliCapture(['connection', 'status', '--session', session, '--json'], {
      env: foreign,
    });
    expect(status.code).toBe(1);
    expect(status.stdout).not.toContain(hostedDevice.id);
    // No record verifies a credential, so forget clears local state for any credential at the
    // saved origin, without the saved attachment credential.
    const forgotten = await runCliCapture(
      ['disconnect', '--forget', '--session', session, '--json'],
      { env: foreign, sendToDaemon: front },
    );
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
    expect(forgotten.calls).toEqual([]);
    expect(readRemoteConnectionState(location)).toBeNull();
  },
);

test.each(sessions)(
  'forget refuses another identity on a released booking of session %s',
  async (session) => {
    const { env, location } = await book(session, 'api-key');
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      phase: 'closing',
      brokerReleased: true,
    });
    const refused = await runCliCapture(
      ['disconnect', '--forget', '--session', session, '--json'],
      { env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey } },
    );
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(readCloudConnection(location)?.brokerReleased).toBe(true);
  },
);

test.each(sessions)(
  'disconnect refuses a replaced login for session %s before refreshing it',
  async (session) => {
    const { env, fetchMock, location } = await book(session, 'login');
    const caller = callerEnv(env, 'replaced-login');
    const refused = await runCliCapture(['disconnect', '--session', session, '--json'], {
      env: caller,
    });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readCloudConnection(location)?.id).toBe(hostedDevice.id);
  },
);

/** Books a proxy-front session whose device lease the front issued at `open`. */
async function bookProxyFront(session: string) {
  const front = withLeaseAllocation();
  const booked = await book(session, 'api-key', { device: proxyFrontDevice, front });
  const opened = await runCliCapture(
    ['open', 'com.apple.Preferences', '--session', session, '--json'],
    { env: booked.env, sendToDaemon: front },
  );
  expect(opened.code, opened.stdout).toBeNull();
  return { ...booked, front };
}

test.each(sessions)(
  'a record of another generation leaves session %s to a local forget',
  async (session) => {
    const { env, front, location } = await bookProxyFront(session);
    // The record names a later generation of the same identity than the saved connection.
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      generation: 'other-generation',
    });
    const refused = await runCliCapture(['disconnect', '--session', session, '--json'], {
      env,
      sendToDaemon: front,
    });
    expect(JSON.parse(refused.stdout).error).toMatchObject({
      details: { reason: 'cloud_connection_changed' },
      hint: expect.stringMatching(
        /Run agent-device disconnect --forget --session <name> with the same --state-dir as this command, then connect again/,
      ),
    });
    expect(refused.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
    expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(hostedDevice.id);

    // The saved connection's booking cannot be verified, so forget clears it locally and never
    // sends the saved attachment credential.
    const forgotten = await runCliCapture(
      ['disconnect', '--forget', '--session', session, '--json'],
      { env, sendToDaemon: front },
    );
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
    expect(forgotten.calls).toEqual([]);
    expect(readRemoteConnectionState(location)).toBeNull();
    expect(readCloudConnection(location)).toBeNull();
  },
);

test.each(sessions)(
  'disconnect admits the caller to a booking of session %s the broker already released',
  async (session) => {
    const { env, front, fetchMock, location } = await bookProxyFront(session);
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      phase: 'closing',
      brokerReleased: true,
    });
    const args = ['disconnect', '--session', session, '--json'];
    const refused = await runCliCapture(args, {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey },
      sendToDaemon: front,
    });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(refused.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);

    const disconnected = await runCliCapture(args, { env, sendToDaemon: front });
    expect(disconnected.code, disconnected.stdout).toBeNull();
    expect(disconnected.calls.map(({ command }) => command)).toEqual(['lease_release']);
    expect(readCloudConnection(location)).toBeNull();
    expect(brokerCalls(fetchMock)).toEqual([]);
  },
);

test.each(sessions)(
  "forget clears session %s's unbound booking for the owner's own key, without saved credentials",
  async (session) => {
    const { env, front, location } = await bookProxyFront(session);
    const { accountBinding: _unbound, ...record } = readCloudConnection(location)!;
    writeCloudConnection(location, record);
    const forgotten = await runCliCapture(
      ['disconnect', '--forget', '--session', session, '--json'],
      { env, sendToDaemon: front },
    );
    expect(forgotten.code, forgotten.stdout).toBeNull();
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
    expect(forgotten.calls).toEqual([]);
    expect(readCloudConnection(location)).toBeNull();
  },
);

test.each(sessions)(
  'with no identity source, forget of session %s refuses a credential before removing files',
  async (session) => {
    const { env, location } = await book(session, 'api-key');
    removeRemoteConnectionState(location);
    const recordFile = path.join(cloudConnectionDir(location), 'record.json');
    fs.writeFileSync(recordFile, '{');
    const forgetArgs = ['disconnect', '--forget', '--session', session, '--json'];
    const refused = await runCliCapture(forgetArgs, {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey },
    });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(fs.existsSync(recordFile)).toBe(true);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);

    const bare = { AGENT_DEVICE_STATE_DIR: env.AGENT_DEVICE_STATE_DIR } as Env;
    const forgotten = await runCliCapture(forgetArgs, { env: bare });
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
    expect(fs.existsSync(recordFile)).toBe(false);
  },
);

test.each(sessions)(
  'the sweep leaves an expired record of session %s whose saved state names another booking',
  async (session) => {
    const { owner, location } = await book(session, 'api-key');
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      generation: 'other-generation',
      deadlineAt: new Date(Date.now() - 1000).toISOString(),
    });
    // The owner is admitted to the expired record, but the attachment belongs to the saved state.
    await runCliCapture(['connection', 'status', '--json'], { env: owner });
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
  },
);

test.each(sessions)(
  "connect refuses another identity before cleaning up or comparing session %s's booking",
  async (session) => {
    const { env, fetchMock, location } = await book(session, 'api-key');
    const released = { ...readCloudConnection(location)!, phase: 'closing', brokerReleased: true };
    writeCloudConnection(location, released as Parameters<typeof writeCloudConnection>[1]);
    const foreign = { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey };
    for (const args of [
      [...connectArgs, '--session', session],
      [...connectArgs, '--session', session, '--force', '--target', 'tv'],
    ]) {
      const refused = await runCliCapture(args, { env: foreign });
      expect(JSON.parse(refused.stdout).error.details.reason, args.join(' ')).toBe(
        'cloud_connection_credential_mismatch',
      );
      expect(refused.stdout).not.toContain('"active"');
      expect(brokerCalls(fetchMock)).toEqual([]);
      expect(readCloudConnection(location)).toEqual(released);
      expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(hostedDevice.id);
    }
  },
);

test.each(sessions)(
  'a device command checks identity on session %s before the released-booking fence',
  async (session) => {
    const { env, location } = await book(session, 'api-key');
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      phase: 'closing',
      brokerReleased: true,
    });
    const result = await runCliCapture(['snapshot', '--session', session, '--json'], {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey },
    });
    expect(JSON.parse(result.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(result.calls).toEqual([]);
  },
);

test.each(sessions)(
  'a device command checks identity on session %s before loading its damaged profile',
  async (session) => {
    const { env, location } = await book(session, 'api-key');
    const profile = readRemoteConnectionState(location)!.remoteConfigPath;
    fs.writeFileSync(profile, '{}');
    const result = await runCliCapture(['open', 'Maps', '--session', session, '--json'], {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey },
    });
    expect(JSON.parse(result.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(result.stdout).not.toContain(profile);
    expect(result.calls).toEqual([]);
  },
);

/** The booking's environment without a session name, as a bare command sees it. */
function bareForeignEnv(env: Env): Env {
  const { AGENT_DEVICE_SESSION: _named, ...rest } = env;
  return { ...rest, AGENT_DEVICE_CLOUD_API_KEY: foreignKey } as Env;
}

const bareCommands = [
  ['open', 'Maps', '--json'],
  ['snapshot', '--json'],
];

test('a bare command asks for the session before checking identity on a named-only booking', async () => {
  const { env, location } = await book('cloud-qa', 'api-key');
  for (const args of bareCommands) {
    const result = await runCliCapture(args, { env: bareForeignEnv(env) });
    expect(JSON.parse(result.stdout).error, args.join(' ')).toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'REMOTE_SESSION_REQUIRED' },
    });
    expect(result.calls).toEqual([]);
  }
  expect(readCloudConnection(location)?.id).toBe(hostedDevice.id);
});

test.each([
  ['expired', { deadlineAt: new Date(Date.now() - 1000).toISOString() }],
  ['broker-released', { phase: 'closing', brokerReleased: true }],
] as const)(
  'a bare command asks for the session before checking identity on an unselected %s default',
  async (_label, change) => {
    const { env, location } = await book('default', 'api-key');
    const record = { ...readCloudConnection(location)!, ...change };
    writeCloudConnection(location, record as Parameters<typeof writeCloudConnection>[1]);
    if ('deadlineAt' in change) {
      // The saved state carries the deadline that selection reads.
      const state = readRemoteConnectionState(location)!;
      writeRemoteConnectionState({
        stateDir: location.stateDir,
        state: {
          ...state,
          cloudSession: { ...state.cloudSession!, deadlineAt: change.deadlineAt },
        },
      });
    }
    for (const args of bareCommands) {
      const result = await runCliCapture(args, { env: bareForeignEnv(env) });
      expect(JSON.parse(result.stdout).error, args.join(' ')).toMatchObject({
        code: 'INVALID_ARGS',
        details: { reason: 'REMOTE_SESSION_REQUIRED' },
      });
      expect(result.calls).toEqual([]);
    }
  },
);

test.each(sessions)(
  "connect never releases the lease of session %s's unbound released booking",
  async (session) => {
    const { env, fetchMock, location } = await book(session, 'api-key');
    const { accountBinding: _bound, ...unbound } = readCloudConnection(location)!;
    const released = { ...unbound, phase: 'closing', brokerReleased: true };
    writeCloudConnection(location, released as Parameters<typeof writeCloudConnection>[1]);
    const result = await runCliCapture([...connectArgs, '--session', session], {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: foreignKey },
    });
    const { error } = JSON.parse(result.stdout);
    expect(error.details.reason).toBe('cloud_connection_credential_mismatch');
    // No credential can help here, so the hint names forget for this session only.
    expect(error.hint).toContain('disconnect --forget --session <name>, naming default');
    expect(error.hint).not.toContain('that booked it');
    expect(result.calls).toEqual([]);
    expect(brokerCalls(fetchMock)).toEqual([]);
    expect(readCloudConnection(location)).toEqual(released);
    expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(hostedDevice.id);
  },
);

/** Writes an unleased direct profile next to the booking's state directory. */
function directProfile(env: Env, extra: Record<string, string> = {}): string {
  const profile = path.join(path.dirname(env.AGENT_DEVICE_STATE_DIR), `direct-${Date.now()}.json`);
  fs.writeFileSync(
    profile,
    JSON.stringify({
      daemonBaseUrl: 'https://proxy.example/agent-device',
      platform: 'ios',
      tenant: 'direct-tenant',
      runId: 'direct-run',
      ...extra,
    }),
  );
  return profile;
}

test('an explicit unleased profile is served beside an unrelated named hosted booking', async () => {
  const { env } = await book('cloud-qa', 'api-key');
  const profile = directProfile(env);
  const { AGENT_DEVICE_SESSION: _named, ...bare } = env;
  const result = await runCliCapture(['snapshot', '--remote-config', profile, '--json'], {
    env: {
      ...bare,
      AGENT_DEVICE_CLOUD_API_KEY: foreignKey,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'proxy-token',
    },
  });
  expect(result.stdout, result.stdout).not.toContain('REMOTE_SESSION_REQUIRED');
  expect(result.stdout).not.toContain('cloud_connection_credential_mismatch');
  // The explicit profile's daemon is asked, as with no hosted booking at all.
  expect(result.calls.length, result.stdout).toBeGreaterThan(0);
});

test("a direct profile that redirects to another state directory checks identity on that directory's booking", async () => {
  const { env, location } = await book('cloud-qa', 'api-key');
  const stateDirA = path.join(path.dirname(env.AGENT_DEVICE_STATE_DIR), `redirect-${Date.now()}`);
  const profile = directProfile(env, { stateDir: env.AGENT_DEVICE_STATE_DIR });
  const direct = await runCliCapture(
    [
      'connect',
      '--remote-config',
      profile,
      '--session',
      'cloud-qa',
      '--state-dir',
      stateDirA,
      '--json',
    ],
    { env: { ...env, AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'proxy-token' } },
  );
  expect(direct.code, direct.stdout).toBeNull();
  expect(readRemoteConnectionState({ stateDir: stateDirA, session: 'cloud-qa' })).toMatchObject({
    remoteConfigPath: profile,
  });
  const result = await runCliCapture(['snapshot', '--session', 'cloud-qa', '--json'], {
    env: {
      ...env,
      AGENT_DEVICE_STATE_DIR: stateDirA,
      AGENT_DEVICE_CLOUD_API_KEY: foreignKey,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'proxy-token',
    },
    defaultResponse: { ok: true, data: { nodes: [] } },
  });
  expect(JSON.parse(result.stdout).error?.details?.reason, result.stdout).toBe(
    'cloud_connection_credential_mismatch',
  );
  expect(result.calls).toEqual([]);
  expect(readCloudConnection(location)?.id).toBe(hostedDevice.id);
});

function writeRawLogin(stateDir: string, content: string): string {
  const authDir = path.join(stateDir, 'auth');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const file = path.join(authDir, 'cli-session.json');
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

function writeStaleV1Login(env: Env): string {
  return writeRawLogin(
    env.AGENT_DEVICE_STATE_DIR,
    JSON.stringify({
      version: 1,
      id: 'stale-login',
      cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
      refreshCredential: 'stale-refresh-credential',
      createdAt: new Date().toISOString(),
    }),
  );
}

function expireUnbound(
  location: { stateDir: string; session: string },
  extra: Partial<NonNullable<ReturnType<typeof readCloudConnection>>> = {},
): void {
  const { accountBinding: _unbound, ...record } = readCloudConnection(location)!;
  writeCloudConnection(location, {
    ...record,
    ...extra,
    deadlineAt: new Date(Date.now() - 1000).toISOString(),
  });
}

test.each(
  sessions.flatMap((session) =>
    (['stale-v1', 'malformed'] as const).map((kind) => [session, kind] as const),
  ),
)(
  'an unverifiable (%s / %s) login sweeps expired proxy-front files locally without saved credentials',
  async (session, kind) => {
    const { env, front, location } = await bookProxyFront(session);
    expire(location);
    if (kind === 'stale-v1') writeStaleV1Login(env);
    else writeRawLogin(env.AGENT_DEVICE_STATE_DIR, '{');

    const result = await runCliCapture(['connection', 'status', '--session', session, '--json'], {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
      sendToDaemon: front,
    });
    expect(JSON.parse(result.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(result.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  },
);

test.skipIf(process.platform === 'win32')(
  'an unreadable saved login sweeps expired proxy-front files locally without saved credentials, even with another base URL',
  async () => {
    for (const baseUrl of [undefined, 'https://other-cloud.example']) {
      const { env, front, location } = await bookProxyFront('cloud-qa');
      expire(location);
      const sessionFile = writeRawLogin(env.AGENT_DEVICE_STATE_DIR, '{"version":2}');
      fs.chmodSync(sessionFile, 0o000);
      try {
        const result = await runCliCapture(
          ['connection', 'status', '--session', 'cloud-qa', '--json'],
          {
            env: {
              ...env,
              AGENT_DEVICE_CLOUD_API_KEY: undefined,
              ...(baseUrl ? { AGENT_DEVICE_CLOUD_BASE_URL: baseUrl } : {}),
            },
            sendToDaemon: front,
          },
        );
        expect(JSON.parse(result.stdout).error.details.reason).toBe(
          'cloud_connection_credential_mismatch',
        );
        expect(result.calls).toEqual([]);
        expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
      } finally {
        fs.chmodSync(sessionFile, 0o600);
      }
    }
  },
);

test('forget with a stale v1 login clears a bound booking locally without saved credentials and refuses with no identity source', async () => {
  const { env, front, location } = await bookProxyFront('cloud-qa');
  writeStaleV1Login(env);

  const forgotten = await runCliCapture(
    ['disconnect', '--forget', '--session', 'cloud-qa', '--json'],
    { env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined }, sendToDaemon: front },
  );
  expect(forgotten.code, forgotten.stdout).toBeNull();
  expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
  expect(forgotten.calls).toEqual([]);
  expect(readCloudConnection(location)).toBeNull();

  const second = await book('cloud-qa', 'api-key');
  removeRemoteConnectionState(second.location);
  writeStaleV1Login(second.env);
  fs.writeFileSync(path.join(cloudConnectionDir(second.location), 'record.json'), '{');
  const refused = await runCliCapture(
    ['disconnect', '--forget', '--session', 'cloud-qa', '--json'],
    { env: { ...second.env, AGENT_DEVICE_CLOUD_API_KEY: undefined } },
  );
  expect(JSON.parse(refused.stdout).error.details.reason).toBe(
    'cloud_connection_credential_mismatch',
  );
});

test.each(sessions)(
  'the sweep clears an expired pending or unbound proxy-front booking of session %s without sending saved credentials',
  async (session) => {
    const pending = await bookProxyFront(session);
    removeRemoteConnectionState(pending.location);
    expireUnbound(pending.location, { phase: 'pending' });
    const pendingSweep = await runCliCapture(['connection', 'status', '--json'], {
      env: pending.env,
      sendToDaemon: pending.front,
    });
    expect(pendingSweep.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(pending.location))).toBe(false);

    const { env, front, location } = await bookProxyFront(session);
    expireUnbound(location);
    const foreignOrigin: Env = {
      ...env,
      AGENT_DEVICE_CLOUD_BASE_URL: 'https://other-cloud.example',
      AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'https://other-cloud.example',
    };
    const refused = await runCliCapture(['connection', 'status', '--json'], {
      env: foreignOrigin,
      sendToDaemon: front,
    });
    expect(refused.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);

    const swept = await runCliCapture(['connection', 'status', '--json'], {
      env,
      sendToDaemon: front,
    });
    expect(swept.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  },
);

test.each(['malformed', 'stale-v1'] as const)(
  'an unverifiable (%s) login without an API key sweeps an expired booking even with another AGENT_DEVICE_CLOUD_BASE_URL',
  async (kind) => {
    const { env, front, location } = await bookProxyFront('cloud-qa');
    expire(location);
    if (kind === 'stale-v1') writeStaleV1Login(env);
    else writeRawLogin(env.AGENT_DEVICE_STATE_DIR, '{');

    const result = await runCliCapture(
      ['connection', 'status', '--session', 'cloud-qa', '--json'],
      {
        env: {
          ...env,
          AGENT_DEVICE_CLOUD_API_KEY: undefined,
          AGENT_DEVICE_CLOUD_BASE_URL: 'https://other-cloud.example',
        },
        sendToDaemon: front,
      },
    );
    expect(JSON.parse(result.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(result.calls).toEqual([]);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  },
);

test('a verified v2 login with another AGENT_DEVICE_CLOUD_BASE_URL still does not sweep an expired booking', async () => {
  const { env, front, location } = await bookProxyFront('cloud-qa');
  expire(location);
  storeLogin(env, 'owner-login');

  await runCliCapture(['connection', 'status', '--session', 'cloud-qa', '--json'], {
    env: {
      ...env,
      AGENT_DEVICE_CLOUD_API_KEY: undefined,
      AGENT_DEVICE_CLOUD_BASE_URL: 'https://other-cloud.example',
    },
    sendToDaemon: front,
  });
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
});

test.each(sessions)(
  'plain disconnect on an expired unbound proxy-front booking of session %s keeps the sidecar so broker-verified teardown releases its lease',
  async (session) => {
    const { env, front, fetchMock, location } = await bookProxyFront(session);
    expireUnbound(location);
    fetchMock.mockImplementation(async (url: URL, init: RequestInit) => {
      if (init.method === 'GET' && url.pathname === '/v1/sessions') {
        return Response.json({ id: proxyFrontDevice.id, state: 'settled' });
      }
      return new Response(null, { status: 204 });
    });

    const disconnected = await runCliCapture(['disconnect', '--session', session, '--json'], {
      env,
      sendToDaemon: front,
    });
    expect(disconnected.code, disconnected.stdout).toBeNull();
    expect(disconnected.calls.map(({ command }) => command)).toEqual(['lease_release']);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
    expect(readCloudConnection(location)).toBeNull();
  },
);

test('connect cloud --force and unfinished disconnect keep an expired unbound proxy-front sidecar while other sessions sweep locally', async () => {
  const forceCase = await bookProxyFront('cloud-qa');
  expireUnbound(forceCase.location);
  forceCase.fetchMock.mockImplementation(async (url: URL, init: RequestInit) => {
    if (init.method === 'GET' && url.pathname === '/v1/sessions') {
      return Response.json({ id: proxyFrontDevice.id, state: 'settled' });
    }
    if (init.method === 'POST' && url.pathname === '/v1/sessions') {
      return Response.json(proxyFrontDevice, { status: 201 });
    }
    return new Response(null, { status: 204 });
  });
  const replaced = await runCliCapture([...connectArgs, '--session', 'cloud-qa', '--force'], {
    env: forceCase.env,
    sendToDaemon: forceCase.front,
  });
  expect(replaced.code, replaced.stdout).toBeNull();
  expect(replaced.calls.map(({ command }) => command)).toContain('lease_release');

  const pendingCase = await bookProxyFront('cloud-qa');
  expireUnbound(pendingCase.location, { phase: 'pending' });
  pendingCase.fetchMock.mockImplementation(async (url: URL, init: RequestInit) => {
    if (init.method === 'GET' && url.pathname === '/v1/sessions') {
      return Response.json({ id: proxyFrontDevice.id, state: 'settled' });
    }
    return new Response(null, { status: 204 });
  });
  const refused = await runCliCapture(['disconnect', '--session', 'cloud-qa', '--json'], {
    env: pendingCase.env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release'
        ? { ok: false, error: { code: 'COMMAND_FAILED', message: 'release denied' } }
        : { ok: true, data: {} },
  });
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_connect_rollback_failed');
  expect(fs.existsSync(cloudAttachmentPath(pendingCase.location))).toBe(true);

  const otherCase = await bookProxyFront('cloud-qa');
  expireUnbound(otherCase.location);
  const disconnected = await runCliCapture(['disconnect', '--session', 'other-session', '--json'], {
    env: otherCase.env,
    sendToDaemon: otherCase.front,
  });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(disconnected.calls).toEqual([]);
  expect(fs.existsSync(cloudAttachmentPath(otherCase.location))).toBe(false);
});

test('forget recovers an orphan attachment with no identity source when cli-session.json is malformed or unreadable', async () => {
  const malformedCase = await book('cloud-qa', 'api-key');
  removeRemoteConnectionState(malformedCase.location);
  const recordFile = path.join(cloudConnectionDir(malformedCase.location), 'record.json');
  fs.writeFileSync(recordFile, '{');
  writeRawLogin(malformedCase.env.AGENT_DEVICE_STATE_DIR, '{');
  const forgotten = await runCliCapture(
    ['disconnect', '--forget', '--session', 'cloud-qa', '--json'],
    { env: { ...malformedCase.env, AGENT_DEVICE_CLOUD_API_KEY: undefined } },
  );
  expect(forgotten.code, forgotten.stdout).toBeNull();
  expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
  expect(fs.existsSync(recordFile)).toBe(false);
  expect(fs.existsSync(cloudAttachmentPath(malformedCase.location))).toBe(false);

  if (process.platform === 'win32') return;
  const unreadableCase = await book('cloud-qa', 'api-key');
  removeRemoteConnectionState(unreadableCase.location);
  const unreadableRecord = path.join(cloudConnectionDir(unreadableCase.location), 'record.json');
  fs.writeFileSync(unreadableRecord, '{');
  const sessionFile = writeRawLogin(unreadableCase.env.AGENT_DEVICE_STATE_DIR, '{"version":2}');
  fs.chmodSync(sessionFile, 0o000);
  try {
    const recovered = await runCliCapture(
      ['disconnect', '--forget', '--session', 'cloud-qa', '--json'],
      { env: { ...unreadableCase.env, AGENT_DEVICE_CLOUD_API_KEY: undefined } },
    );
    expect(recovered.code, recovered.stdout).toBeNull();
    expect(JSON.parse(recovered.stdout).data).toMatchObject({ forgotten: true });
    expect(fs.existsSync(unreadableRecord)).toBe(false);
    expect(fs.existsSync(cloudAttachmentPath(unreadableCase.location))).toBe(false);
  } finally {
    fs.chmodSync(sessionFile, 0o600);
  }
});

test('plain disconnect with a malformed cli-session.json keeps reporting cloud_api_key_required', async () => {
  const { env, fetchMock, location } = await book('cloud-qa', 'api-key');
  writeRawLogin(env.AGENT_DEVICE_STATE_DIR, '{');

  const refused = await runCliCapture(['disconnect', '--session', 'cloud-qa', '--json'], {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
  });
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_api_key_required');
  expect(brokerCalls(fetchMock)).toEqual([]);
  expect(readCloudConnection(location)?.id).toBe(hostedDevice.id);
});
