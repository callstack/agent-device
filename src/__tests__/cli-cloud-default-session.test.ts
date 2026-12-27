import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  readActiveConnectionState,
  readRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { writeCliSession } from '../cli/auth-session.ts';
import {
  cloudConnectionDir,
  prepareCloudConnection,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { readCloudSessionRequest } from '../cli/connection/cloud-session-api.ts';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  stubFetchWithReceipts,
} from './cli-cloud-session.fixtures.ts';

// `connect cloud` without a session books the reserved session `default` and is then exactly
// `--session default`. A command that names no session resolves to `default` while it holds a hosted
// booking. Otherwise the 0.22 lookup is unchanged: the default session, then the active pointer.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Env = Omit<ReturnType<typeof cloudEnv>, 'AGENT_DEVICE_CLOUD_API_KEY'> & {
  AGENT_DEVICE_CLOUD_API_KEY?: string;
};

function bareEnv(): Env {
  const { AGENT_DEVICE_SESSION: _named, ...env } = cloudEnv();
  return env as Env;
}

const defaultLocation = (env: Env) => ({
  stateDir: env.AGENT_DEVICE_STATE_DIR,
  session: 'default',
});

/** The hosted broker, plus the login refresh endpoint, so a stored login can book and act. */
function stubBroker() {
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/cli-session/refresh')) {
      return Response.json({ accessToken: 'login-access-token' });
    }
    if (init.method === 'POST') return Response.json(hostedDevice, { status: 201 });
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

/** A direct remote profile with no lease provider, such as a remote Mac. */
function writeDirectProfile(env: Env): string {
  const profile = path.join(env.AGENT_DEVICE_STATE_DIR, 'direct.remote.json');
  fs.writeFileSync(
    profile,
    JSON.stringify({
      daemonBaseUrl: 'http://remote-mac.example.test:9124/agent-device',
      tenant: 'direct-tenant',
      sessionIsolation: 'tenant',
      runId: 'direct-run',
      platform: 'android',
      daemonAuthToken: 'direct-daemon-token',
    }),
  );
  return profile;
}

function ok(result: Awaited<ReturnType<typeof runCliCapture>>) {
  expect(result.code, result.stderr || result.stdout).toBeNull();
  return JSON.parse(result.stdout).data;
}

/** The command's JSON output without the fields that differ on every run. */
function stableOutput(result: Awaited<ReturnType<typeof runCliCapture>>, stateDir: string) {
  return JSON.parse(result.stdout.replaceAll(stateDir, '<state>'), (key, value) =>
    ['connectedAt', 'updatedAt', 'diagnosticId', 'logPath'].includes(key) ? undefined : value,
  );
}

/** What a daemon request targets: its command, session and daemon. */
function targets(result: Awaited<ReturnType<typeof runCliCapture>>) {
  return result.calls.map(({ command, session, flags }) => [
    command,
    session,
    flags?.daemonBaseUrl,
  ]);
}

function errorOf(result: Awaited<ReturnType<typeof runCliCapture>>) {
  return JSON.parse(result.stdout).error as { code: string; details?: { reason?: string } };
}

test('connect cloud without a session books default, and bare commands then act on it', async () => {
  const env = bareEnv();
  const fetchMock = stubBroker();

  expect(ok(await runCliCapture(connectArgs, { env }))).toMatchObject({
    session: 'default',
    cloudSessionId: hostedDevice.id,
  });
  expect(readRemoteConnectionState(defaultLocation(env))?.cloudSession?.id).toBe(hostedDevice.id);
  // The same booking as --session default: a named connect revalidates it instead of booking.
  ok(await runCliCapture([...connectArgs, '--session', 'default'], { env }));
  ok(await runCliCapture(connectArgs, { env }));
  expect(brokerCalls(fetchMock)).toEqual(['POST /v1/sessions']);

  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], { env });
  ok(opened);
  expect(opened.calls.map(({ command, session }) => [command, session])).toEqual([
    ['open', 'default'],
  ]);
  expect(opened.calls[0]?.flags?.daemonBaseUrl).toBe(hostedDevice.attach.daemonBaseUrl);
  expect(ok(await runCliCapture(['connection', 'status', '--json'], { env }))).toMatchObject({
    session: 'default',
    cloudSessionId: hostedDevice.id,
  });
  expect(ok(await runCliCapture(['disconnect', '--json'], { env }))).toMatchObject({
    session: 'default',
    cloudSessionId: hostedDevice.id,
    released: true,
  });
  expect(brokerCalls(fetchMock)).toEqual([
    'POST /v1/sessions',
    `DELETE /v1/sessions/${hostedDevice.id}`,
  ]);
  expect(readCloudConnection(defaultLocation(env))).toBeNull();
});

test('a bare connect with no target books default like connect cloud', async () => {
  const env = bareEnv();
  stubBroker();
  const connected = await runCliCapture(['connect', '--platform', 'ios', '--json'], { env });
  expect(ok(connected).session).toBe('default');
  expect(readCloudConnection(defaultLocation(env))?.id).toBe(hostedDevice.id);
});

test('a bare disconnect --forget forgets the default booking like --session default', async () => {
  const env = bareEnv();
  const fetchMock = stubBroker();
  ok(await runCliCapture(connectArgs, { env }));
  expect(ok(await runCliCapture(['disconnect', '--forget', '--json'], { env }))).toMatchObject({
    session: 'default',
    forgotten: true,
  });
  expect(readCloudConnection(defaultLocation(env))).toBeNull();
  expect(readRemoteConnectionState(defaultLocation(env))).toBeNull();
  expect(brokerCalls(fetchMock)[0]).toBe('POST /v1/sessions');
});

test('a direct default keeps serving bare commands, and connect cloud meets it as --session default', async () => {
  const env = bareEnv();
  const fetchMock = stubBroker();
  const profile = writeDirectProfile(env);
  ok(
    await runCliCapture(['connect', '--remote-config', profile, '--session', 'default', '--json'], {
      env,
    }),
  );

  const bare = await runCliCapture(connectArgs, { env });
  const named = await runCliCapture([...connectArgs, '--session', 'default'], { env });
  expect(bare.code).toBe(1);
  expect(stableOutput(bare, env.AGENT_DEVICE_STATE_DIR)).toEqual(
    stableOutput(named, env.AGENT_DEVICE_STATE_DIR),
  );
  expect(errorOf(bare).details?.reason).toBe('connection_kind_conflict');
  expect(brokerCalls(fetchMock)).toEqual([]);

  const opened = await runCliCapture(['open', 'Maps', '--json'], { env });
  expect(opened.calls[0]?.flags?.daemonBaseUrl).toBe(
    'http://remote-mac.example.test:9124/agent-device',
  );
});

test('the default booking comes before the active pointer, as the default session does on 0.22', async () => {
  const env = bareEnv();
  stubBroker();
  const profile = writeDirectProfile(env);
  const direct = ok(
    await runCliCapture(['connect', '--remote-config', profile, '--json'], { env }),
  );
  const before = await runCliCapture(['open', 'Maps', '--json'], { env });
  expect(before.calls.map(({ session }) => session)).toEqual([direct.session]);

  ok(await runCliCapture(connectArgs, { env }));
  const after = await runCliCapture(['open', 'Maps', '--json'], { env });
  expect(after.calls.map(({ session }) => session)).toEqual(['default']);
  expect(after.calls[0]?.flags?.daemonBaseUrl).toBe(hostedDevice.attach.daemonBaseUrl);
  // Naming the direct session still reaches it.
  const named = await runCliCapture(['open', 'Maps', '--session', direct.session, '--json'], {
    env,
  });
  expect(named.calls[0]?.flags?.daemonBaseUrl).toBe(
    'http://remote-mac.example.test:9124/agent-device',
  );
});

test('a hosted session booked under another name still needs its name, as on 0.22', async () => {
  const env = bareEnv();
  const fetchMock = stubBroker();
  ok(await runCliCapture([...connectArgs, '--session', 'qa'], { env }));
  for (const args of [
    ['open', 'Maps', '--json'],
    ['connection', 'status', '--json'],
    ['disconnect', '--json'],
    ['disconnect', '--forget', '--json'],
  ]) {
    const result = await runCliCapture(args, { env });
    expect(result.calls).toEqual([]);
    expect(errorOf(result), result.stdout).toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'REMOTE_SESSION_REQUIRED' },
    });
  }
  expect(readCloudConnection({ stateDir: env.AGENT_DEVICE_STATE_DIR, session: 'qa' })?.id).toBe(
    hostedDevice.id,
  );
  expect(brokerCalls(fetchMock)).toEqual(['POST /v1/sessions']);
});

test('a named direct connect beside the default booking leaves bare commands on the booking', async () => {
  const env = bareEnv();
  stubBroker();
  ok(await runCliCapture(connectArgs, { env }));
  const profile = writeDirectProfile(env);
  ok(
    await runCliCapture(['connect', '--remote-config', profile, '--session', 'qa', '--json'], {
      env,
    }),
  );
  expect(readActiveConnectionState({ stateDir: env.AGENT_DEVICE_STATE_DIR })?.session).toBe('qa');

  const bare = await runCliCapture(['open', 'Maps', '--json'], { env });
  const named = await runCliCapture(['open', 'Maps', '--session', 'default', '--json'], { env });
  expect(targets(bare)).toEqual(targets(named));
  expect(bare.calls[0]?.flags?.daemonBaseUrl).toBe(hostedDevice.attach.daemonBaseUrl);
  expect(ok(await runCliCapture(['connection', 'status', '--json'], { env }))).toMatchObject({
    session: 'default',
    cloudSessionId: hostedDevice.id,
  });
});

type Booking = 'api-key' | 'login';
type Caller = 'foreign-key' | 'replaced-login' | 'no-credentials';

const identityCases: Array<[Booking, Caller]> = [
  ['login', 'foreign-key'],
  ['login', 'replaced-login'],
  ['login', 'no-credentials'],
  ['api-key', 'foreign-key'],
  ['api-key', 'no-credentials'],
];

const identityCommands = [
  ['open', 'Maps', '--json'],
  ['connection', 'status', '--json'],
  ['disconnect', '--json'],
  ['disconnect', '--forget', '--json'],
];

/** Books default as `booking`, then runs `args` as `caller`, and reports everything observable. */
async function runAsOtherIdentity(booking: Booking, caller: Caller, args: string[]) {
  const env = bareEnv();
  const fetchMock = stubBroker();
  const owner: Env =
    booking === 'login' ? { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined } : { ...env };
  if (booking === 'login') storeLogin(env, 'owner-login');
  ok(await runCliCapture(connectArgs, { env: owner }));
  fetchMock.mockClear();

  let callerEnv: Env = { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'another-account-key' };
  if (caller === 'replaced-login') {
    storeLogin(env, 'replacement-login');
    callerEnv = { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined };
  } else if (caller === 'no-credentials') {
    callerEnv = { AGENT_DEVICE_STATE_DIR: env.AGENT_DEVICE_STATE_DIR } as Env;
  }
  const result = await runCliCapture(args, { env: callerEnv });
  return {
    code: result.code,
    output: stableOutput(result, env.AGENT_DEVICE_STATE_DIR),
    calls: targets(result),
    broker: brokerCalls(fetchMock),
    booking: readCloudConnection(defaultLocation(env))?.id ?? null,
    connection: readRemoteConnectionState(defaultLocation(env))?.cloudSession?.id ?? null,
  };
}

test.each(identityCases)(
  'a %s booking meets a %s caller on bare commands exactly as on --session default',
  async (booking, caller) => {
    for (const args of identityCommands) {
      const named = await runAsOtherIdentity(booking, caller, [...args, '--session', 'default']);
      const bare = await runAsOtherIdentity(booking, caller, args);
      expect(bare, args.join(' ')).toEqual(named);
    }
  },
);

/** What a daemon request asks of the session lock: its target and the policy that guards it. */
function lockRequests(result: Awaited<ReturnType<typeof runCliCapture>>) {
  return result.calls.map(({ command, session, meta, flags }) => [
    command,
    session,
    meta?.lockPolicy,
    meta?.lockPlatform,
    flags?.platform,
  ]);
}

test('a bare command on the default booking sends the session lock policy --session default sends', async () => {
  const env = bareEnv();
  stubBroker();
  ok(await runCliCapture(connectArgs, { env }));
  const android = { ...env, AGENT_DEVICE_PLATFORM: 'android' };

  const bare = await runCliCapture(['open', 'Maps', '--json'], { env: android });
  const named = await runCliCapture(['open', 'Maps', '--session', 'default', '--json'], {
    env: android,
  });
  expect(lockRequests(bare)).toEqual(lockRequests(named));
  expect(lockRequests(bare)[0]?.slice(0, 4)).toEqual(['open', 'default', 'reject', 'android']);
});

test.each([
  { mode: 0o770, label: '0770' },
  { mode: 0o775, label: '0775' },
])(
  'bare commands repair a $label state root without a booking and run as on 0.22',
  async ({ mode }) => {
    const env = bareEnv();
    fs.chmodSync(env.AGENT_DEVICE_STATE_DIR, mode);
    const opened = await runCliCapture(['open', 'Maps', '--json'], { env });
    ok(opened);
    expect(opened.calls.map(({ command, session }) => [command, session])).toEqual([
      ['open', 'default'],
    ]);
    expect(fs.statSync(env.AGENT_DEVICE_STATE_DIR).mode & 0o777).toBe(0o700);

    fs.chmodSync(env.AGENT_DEVICE_STATE_DIR, mode);
    expect(ok(await runCliCapture(['connection', 'status', '--json'], { env }))).toEqual({
      connected: false,
      session: 'default',
    });
    expect(fs.statSync(env.AGENT_DEVICE_STATE_DIR).mode & 0o777).toBe(0o700);
  },
);

function writePendingDefault(env: Env): void {
  const record = prepareCloudConnection(
    'default',
    readCloudSessionRequest({ platform: 'ios', json: false, help: false, version: false }),
    env.AGENT_DEVICE_CLOUD_BASE_URL,
    null,
  );
  writeCloudConnection(defaultLocation(env), record);
}

test('a pending default reservation leaves bare commands on the active direct connection', async () => {
  const env = bareEnv();
  const profile = writeDirectProfile(env);
  const direct = ok(
    await runCliCapture(['connect', '--remote-config', profile, '--json'], { env }),
  );
  writePendingDefault(env);

  const opened = await runCliCapture(['open', 'Maps', '--json'], { env });
  expect(targets(opened).map(([, session, daemon]) => [session, daemon])).toEqual([
    [direct.session, 'http://remote-mac.example.test:9124/agent-device'],
  ]);
  expect(ok(await runCliCapture(['connection', 'status', '--json'], { env })).session).toBe(
    direct.session,
  );
});

test.each(['expired', 'released'] as const)(
  'a default booking that is %s falls back to the 0.22 lookup, which refuses it without a session',
  async (kind) => {
    const env = bareEnv();
    stubBroker();
    ok(await runCliCapture(connectArgs, { env }));
    const record = readCloudConnection(defaultLocation(env))!;
    if (kind === 'released') {
      writeCloudConnection(defaultLocation(env), {
        ...record,
        phase: 'closing',
        brokerReleased: true,
      });
    } else {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(record.deadlineAt!) + 1);
    }
    const opened = await runCliCapture(['open', 'Maps', '--json'], { env });
    expect(opened.calls).toEqual([]);
    expect(errorOf(opened)).toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'REMOTE_SESSION_REQUIRED' },
    });
  },
);

/** Books default, then leaves its broker record malformed beside the valid saved binding. */
async function bookWithMalformedRecord(): Promise<Env> {
  const env = bareEnv();
  stubBroker();
  ok(await runCliCapture(connectArgs, { env }));
  fs.writeFileSync(path.join(cloudConnectionDir(defaultLocation(env)), 'record.json'), '{');
  return env;
}

// Status needs a readable record to admit the caller, so it reports the malformed record; forget
// clears it.
test.each([
  [['connection', 'status', '--json'], 1],
  [['disconnect', '--forget', '--json'], null],
] as const)(
  'a malformed default broker record meets bare %j exactly as --session default',
  async (args, code) => {
    const runs = [];
    for (const named of [false, true]) {
      const env = await bookWithMalformedRecord();
      const result = await runCliCapture(named ? [...args, '--session', 'default'] : [...args], {
        env,
      });
      runs.push({
        code: result.code,
        output: stableOutput(result, env.AGENT_DEVICE_STATE_DIR),
        connection: readRemoteConnectionState(defaultLocation(env))?.cloudSession?.id ?? null,
        record: fs.existsSync(path.join(cloudConnectionDir(defaultLocation(env)), 'record.json')),
      });
    }
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[0]?.code).toBe(code);
    if (code)
      expect(runs[0]?.output.error.details.reason).toBe('cloud_connection_record_malformed');
  },
);

test('an unreadable default sidecar without a saved binding leaves the direct connection in status', async () => {
  const env = bareEnv();
  const profile = writeDirectProfile(env);
  const direct = ok(
    await runCliCapture(['connect', '--remote-config', profile, '--json'], { env }),
  );
  writePendingDefault(env);
  fs.writeFileSync(path.join(cloudConnectionDir(defaultLocation(env)), 'record.json'), '{');

  expect(ok(await runCliCapture(['connection', 'status', '--json'], { env }))).toMatchObject({
    session: direct.session,
    connected: true,
  });
});

test.each(['environment', 'config file'] as const)(
  'a bare connect with a daemon URL from the %s does not book default, as on 0.22',
  async (source) => {
    const env = bareEnv();
    const fetchMock = stubBroker();
    const daemonBaseUrl = 'http://self-hosted.example.test:9124';
    let sourced: Env & { AGENT_DEVICE_DAEMON_BASE_URL?: string; AGENT_DEVICE_CONFIG?: string };
    if (source === 'environment') {
      sourced = { ...env, AGENT_DEVICE_DAEMON_BASE_URL: daemonBaseUrl };
    } else {
      const config = path.join(env.AGENT_DEVICE_STATE_DIR, 'agent-device.config.json');
      fs.writeFileSync(config, JSON.stringify({ daemonBaseUrl }));
      sourced = { ...env, AGENT_DEVICE_CONFIG: config };
    }
    const connected = await runCliCapture(['connect', '--platform', 'ios', '--json'], {
      env: sourced,
    });
    expect(connected.calls).toEqual([]);
    expect(errorOf(connected)).toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'REMOTE_SESSION_REQUIRED' },
    });
    expect(brokerCalls(fetchMock)).toEqual([]);
    expect(readCloudConnection(defaultLocation(env))).toBeNull();
  },
);
