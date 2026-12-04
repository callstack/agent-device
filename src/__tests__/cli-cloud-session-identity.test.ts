import { afterEach, expect, test, vi } from 'vitest';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { removeCliSession, writeCliSession } from '../cli/auth-session.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  cloudAttachmentPath,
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

function storeLogin(env: Env, id: string): void {
  writeCliSession({
    stateDir: env.AGENT_DEVICE_STATE_DIR,
    session: {
      version: 2,
      id,
      accountId: `${id}-account`,
      cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
      refreshCredential: `${id}-refresh-credential`,
      createdAt: new Date().toISOString(),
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
      // The user signed in as another account after booking.
      storeLogin(env, 'replacement-login');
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
          /unset AGENT_DEVICE_CLOUD_API_KEY, then run agent-device auth logout and agent-device disconnect --forget --session <name>, both with the same --state-dir/,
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
  'without its record, session %s shows nothing to a credential and forgets locally without one',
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
    const forgetArgs = ['disconnect', '--forget', '--session', session, '--json'];
    const refused = await runCliCapture(forgetArgs, { env: foreign, sendToDaemon: front });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(refused.calls).toEqual([]);
    expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(hostedDevice.id);

    const bare = { AGENT_DEVICE_STATE_DIR: env.AGENT_DEVICE_STATE_DIR } as Env;
    const forgotten = await runCliCapture(forgetArgs, { env: bare, sendToDaemon: front });
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
    // Nothing verified this caller, so the saved attachment credential released no lease.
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
  'a record of another generation stops a credentialed teardown of session %s',
  async (session) => {
    const { env, front, location } = await bookProxyFront(session);
    // The record names a later generation of the same identity than the saved connection.
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      generation: 'other-generation',
    });
    const recovery =
      /unset AGENT_DEVICE_CLOUD_API_KEY, then run agent-device auth logout and agent-device disconnect --forget --session <name>, both with the same --state-dir as this command, then connect again/;
    for (const args of [
      ['disconnect', '--forget', '--session', session, '--json'],
      ['disconnect', '--session', session, '--json'],
    ]) {
      const refused = await runCliCapture(args, { env, sendToDaemon: front });
      expect(JSON.parse(refused.stdout).error, args.join(' ')).toMatchObject({
        details: { reason: 'cloud_connection_changed' },
        hint: expect.stringMatching(recovery),
      });
      expect(refused.calls).toEqual([]);
      expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
      expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(hostedDevice.id);
      expect(readCloudConnection(location)?.generation).toBe('other-generation');
    }

    const bare = { AGENT_DEVICE_STATE_DIR: env.AGENT_DEVICE_STATE_DIR } as Env;
    const forgotten = await runCliCapture(
      ['disconnect', '--forget', '--session', session, '--json'],
      { env: bare, sendToDaemon: front },
    );
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true });
    // The local recovery never sends the saved attachment credential.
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
