import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as retry from '@agent-device/host-kit/retry';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { readCloudCaller } from '../cli/connection/cloud-access.ts';
import {
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import { cloudEnv, connectArgs, hostedDevice, stubCloudApi } from './cli-cloud-session.fixtures.ts';
import { seedConnectionState } from './remote-connection.fixtures.ts';

const SECOND_ID = '00000000-0000-4000-8000-000000000002';
const disconnectAll = ['disconnect', '--all', '--json'];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const at = (env: ReturnType<typeof cloudEnv>, session: string) => ({
  stateDir: env.AGENT_DEVICE_STATE_DIR,
  session,
});

/** Books `first` and `second` in one state directory, one of them outside AGENT_DEVICE_SESSION. */
async function twoBookings() {
  const env = { ...cloudEnv(), AGENT_DEVICE_SESSION: 'first' };
  const broker = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  broker.mockResolvedValueOnce(Response.json({ ...hostedDevice, id: SECOND_ID }, { status: 201 }));
  const second = await runCliCapture([...connectArgs, '--session', 'second'], { env });
  expect(second.code, second.stdout).toBeNull();
  broker.mockClear();
  return { env, broker };
}

function seedDirect(
  env: ReturnType<typeof cloudEnv>,
  session: string,
  options: { leaseBackend?: 'android-instance' | 'macos-app'; profileStateDir?: string } = {},
) {
  const remoteConfigPath = path.join(env.AGENT_DEVICE_STATE_DIR, 'remote.json');
  fs.writeFileSync(
    remoteConfigPath,
    JSON.stringify({ daemonBaseUrl: 'https://daemon.example', stateDir: options.profileStateDir }),
  );
  seedConnectionState({
    stateDir: env.AGENT_DEVICE_STATE_DIR,
    state: {
      session,
      remoteConfigPath,
      tenant: 'acme',
      runId: 'run-1',
      leaseId: 'lease-1',
      leaseBackend: options.leaseBackend ?? 'android-instance',
      daemon: { baseUrl: 'https://daemon.example' },
    },
  });
}

test('releases sessions at the same time, reports the failed one, and a retry takes only that one', async () => {
  const { env, broker } = await twoBookings();
  const otherStateDir = cloudEnv().AGENT_DEVICE_STATE_DIR;
  const both = Promise.withResolvers<void>();
  const ended: string[] = [];
  broker.mockImplementation(async (url) => {
    ended.push(url.pathname);
    if (ended.length === 2) both.resolve();
    // Each release waits for the other, so a sequential run never finishes.
    await both.promise;
    return new Response(null, { status: url.pathname.endsWith(SECOND_ID) ? 503 : 204 });
  });

  const failed = await runCliCapture(disconnectAll, { env });
  expect(failed.code).toBe(1);
  const { success, data } = JSON.parse(failed.stdout);
  expect(success).toBe(true);
  expect(data.sessions).toHaveLength(2);
  expect(data.sessions).toContainEqual({
    connected: false,
    session: 'first',
    cloudSessionId: hostedDevice.id,
    released: true,
  });
  expect(data.sessions).toContainEqual({
    session: 'second',
    released: false,
    error: expect.objectContaining({ code: 'COMMAND_FAILED', message: expect.any(String) }),
  });
  expect(failed.stdout).not.toContain(env.AGENT_DEVICE_CLOUD_API_KEY);
  expect(failed.stdout).not.toContain(hostedDevice.attach.daemonAuthToken);
  expect(readCloudConnection(at(env, 'first'))).toBeNull();
  expect(readCloudConnection(at(env, 'second'))?.id).toBe(SECOND_ID);
  expect(fs.readdirSync(otherStateDir)).toEqual([]);

  broker.mockReset();
  broker.mockResolvedValue(new Response(null, { status: 204 }));
  const retried = await runCliCapture(['disconnect', '--all'], { env });
  expect(retried.code).toBeNull();
  expect(retried.stdout).toBe(
    `second: Ended cloud session "second". Cloud session: ${SECOND_ID}\n`,
  );
  expect(broker.mock.calls.map(([url]) => url.pathname)).toEqual([`/v1/sessions/${SECOND_ID}`]);
  expect(readCloudConnection(at(env, 'second'))).toBeNull();
});

test('releases a booking that a killed connect left without a saved connection', async () => {
  const env = cloudEnv();
  const broker = stubCloudApi();
  const location = at(env, 'killed');
  const origin = env.AGENT_DEVICE_CLOUD_BASE_URL;
  writeCloudConnection(location, {
    session: location.session,
    origin,
    accountBinding: readCloudCaller(location.stateDir, env, origin)!.accountBinding,
    generation: 'killed-generation',
    fingerprint: 'request',
    phase: 'pending',
    id: hostedDevice.id,
  });
  expect(readRemoteConnectionState(location)).toBeNull();

  const result = await runCliCapture(disconnectAll, { env });
  expect(result.code, result.stdout).toBeNull();
  expect(JSON.parse(result.stdout).data.sessions).toEqual([
    { connected: false, session: 'killed', cloudSessionId: hostedDevice.id, released: true },
  ]);
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['DELETE']);
  expect(readCloudConnection(location)).toBeNull();
});

test('a stop that is still pending exits 1 and keeps the booking', async () => {
  const { env, broker } = await twoBookings();
  broker.mockImplementation(async (url) =>
    url.pathname.endsWith(SECOND_ID)
      ? Response.json({ id: SECOND_ID, state: 'ending' }, { status: 202 })
      : new Response(null, { status: 204 }),
  );
  const clock = vi.spyOn(performance, 'now');
  let now = 0;
  clock.mockImplementation(() => now);
  vi.spyOn(retry, 'sleep').mockImplementation(async (ms) => {
    now += ms;
  });
  const result = await runCliCapture(disconnectAll, { env });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).data.sessions).toContainEqual(
    expect.objectContaining({ session: 'second', cloudSessionId: SECOND_ID, released: false }),
  );
  expect(readCloudConnection(at(env, 'second'))?.id).toBe(SECOND_ID);
});

test('a direct provider session keeps its record until a retry releases the lease', async () => {
  const env = { ...cloudEnv(), AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'direct-token' };
  seedDirect(env, 'direct');
  const releases: CapturedDaemonRequest[] = [];
  const daemon = (released: boolean) => async (req: CapturedDaemonRequest) => {
    if (req.command !== 'lease_release') return { ok: true as const, data: {} };
    releases.push(req);
    return released
      ? { ok: true as const, data: { released: true } }
      : { ok: false as const, error: { code: 'COMMAND_FAILED', message: 'Provider is busy.' } };
  };

  const args = [...disconnectAll, '--shutdown'];
  const failed = await runCliCapture(args, { env, sendToDaemon: daemon(false) });
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.stdout).data.sessions).toEqual([
    {
      connected: true,
      session: 'direct',
      released: false,
      leaseId: 'lease-1',
      releaseError: 'Provider is busy.',
    },
  ]);
  expect(failed.stdout).not.toContain('direct-token');
  expect(failed.calls.find(({ command }) => command === 'close')?.flags?.shutdown).toBe(true);
  expect(readRemoteConnectionState(at(env, 'direct'))?.leaseId).toBe('lease-1');

  const retried = await runCliCapture(args, { env, sendToDaemon: daemon(true) });
  expect(retried.code, retried.stdout).toBeNull();
  expect(JSON.parse(retried.stdout).data.sessions).toEqual([
    { connected: false, session: 'direct', released: true },
  ]);
  expect(releases.map(({ meta }) => meta?.leaseId)).toEqual(['lease-1', 'lease-1']);
  expect(readRemoteConnectionState(at(env, 'direct'))).toBeNull();
});

const directEnv = () => ({ ...cloudEnv(), AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'direct-token' });

test.each([
  { reply: { released: false }, code: 1, kept: true },
  { reply: { released: false, absent: true }, code: null, kept: false },
])('a direct release answered with $reply exits $code', async ({ reply, code, kept }) => {
  const env = directEnv();
  seedDirect(env, 'direct');
  const result = await runCliCapture(disconnectAll, {
    env,
    sendToDaemon: async (req) => ({ ok: true, data: req.command === 'lease_release' ? reply : {} }),
  });
  expect(result.code, result.stdout).toBe(code);
  const [entry] = JSON.parse(result.stdout).data.sessions;
  expect(entry).toMatchObject({ connected: kept, session: 'direct', released: false });
  expect(entry.leaseId).toBe(kept ? 'lease-1' : undefined);
  expect(readRemoteConnectionState(at(env, 'direct'))?.leaseId).toBe(kept ? 'lease-1' : undefined);
});

test('a release that fails without a message keeps the record', async () => {
  const env = directEnv();
  seedDirect(env, 'direct');
  const result = await runCliCapture(disconnectAll, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release'
        ? { ok: false, error: { code: 'COMMAND_FAILED', message: '' } }
        : { ok: true, data: {} },
  });
  expect(result.code).toBe(1);
  expect(readRemoteConnectionState(at(env, 'direct'))?.leaseId).toBe('lease-1');
});

test('a lease that the host ends itself needs no confirmation', async () => {
  const env = directEnv();
  seedDirect(env, 'mac', { leaseBackend: 'macos-app' });
  const result = await runCliCapture(disconnectAll, { env });
  expect(result.code, result.stdout).toBeNull();
  expect(result.calls.map(({ command }) => command)).not.toContain('lease_release');
  expect(readRemoteConnectionState(at(env, 'mac'))).toBeNull();
});

test('a profile cannot send a session to another state directory', async () => {
  const env = directEnv();
  const other = cloudEnv().AGENT_DEVICE_STATE_DIR;
  seedDirect(env, 'direct', { profileStateDir: other });
  const result = await runCliCapture(disconnectAll, {
    env,
    defaultResponse: { ok: true, data: { released: true } },
  });
  expect(result.code, result.stdout).toBeNull();
  expect(result.calls.map(({ flags }) => flags?.stateDir)).not.toContain(other);
  expect(result.calls.map(({ flags }) => flags?.stateDir)).toContain(env.AGENT_DEVICE_STATE_DIR);
  expect(fs.readdirSync(other)).toEqual([]);
});

test('damaged and misplaced records are reported, kept and never dispatched', async () => {
  const env = directEnv();
  seedDirect(env, 'direct');
  const records = path.join(env.AGENT_DEVICE_STATE_DIR, 'remote-connections');
  const saved = JSON.parse(fs.readFileSync(path.join(records, 'direct.json'), 'utf8'));
  const damaged = {
    'invalid.json': { ...saved, session: 'invalid', updatedAt: null },
    'misplaced.json': { ...saved, session: 'elsewhere' },
    'pointer.json': { session: 'pointer' },
  };
  for (const [name, record] of Object.entries(damaged)) {
    fs.writeFileSync(path.join(records, name), JSON.stringify(record));
  }
  const result = await runCliCapture(disconnectAll, {
    env,
    defaultResponse: { ok: true, data: { released: true } },
  });
  expect(result.code).toBe(1);
  const { sessions } = JSON.parse(result.stdout).data;
  expect(sessions).toHaveLength(4);
  expect(sessions).toContainEqual({ connected: false, session: 'direct', released: true });
  const failed = sessions.filter((entry: any) => entry.error);
  expect(failed.map((entry: any) => path.basename(entry.error.details.recordPath)).sort()).toEqual(
    Object.keys(damaged),
  );
  expect(result.calls.every(({ session }) => session === 'direct')).toBe(true);
  expect(fs.readdirSync(records).sort()).toEqual(Object.keys(damaged));
});

test('a record that its session cannot find on a case-sensitive disk is a failed entry', async () => {
  const env = directEnv();
  seedDirect(env, 'qa');
  const source = path.join(env.AGENT_DEVICE_STATE_DIR, 'remote-connections', 'qa.json');
  const saved = JSON.parse(fs.readFileSync(source, 'utf8'));
  fs.writeFileSync(source, JSON.stringify({ ...saved, session: 'QA' }));
  // A case-insensitive test host would open qa.json under the older name QA.json.
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, options: 'utf8') => {
    if (path.basename(String(file)) === 'QA.json') {
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    }
    return read(file, options);
  }) as typeof fs.readFileSync);

  const result = await runCliCapture(disconnectAll, { env });
  expect(result.code).toBe(1);
  const { sessions } = JSON.parse(result.stdout).data;
  expect(sessions).toHaveLength(1);
  expect(sessions[0].error.details).toMatchObject({
    reason: 'connection_session_mismatch',
    recordPath: source,
  });
  expect(result.calls).toEqual([]);
  expect(fs.existsSync(source)).toBe(true);
});

test('a record that names no session fails the run and does not stop the others', async () => {
  const env = { ...cloudEnv(), AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'direct-token' };
  seedDirect(env, 'direct');
  const unnamed = path.join(env.AGENT_DEVICE_STATE_DIR, 'cloud-connections', 'a'.repeat(64));
  fs.mkdirSync(unnamed, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(unnamed, 'record.json'), '{', { mode: 0o600 });
  fs.writeFileSync(path.join(env.AGENT_DEVICE_STATE_DIR, 'remote-connections', 'bad.json'), '{');

  const result = await runCliCapture(disconnectAll, {
    env,
    defaultResponse: { ok: true, data: { released: true } },
  });
  expect(result.code).toBe(1);
  const { sessions } = JSON.parse(result.stdout).data;
  expect(sessions.map((entry: any) => entry.error?.details.reason ?? entry.released)).toEqual([
    'cloud_connection_record_unreadable',
    'connection_record_owner_unknown',
    true,
  ]);
});

test('an empty state directory exits 0', async () => {
  const env = cloudEnv();
  const json = await runCliCapture(disconnectAll, { env });
  expect(json.code).toBeNull();
  expect(JSON.parse(json.stdout)).toEqual({ success: true, data: { sessions: [] } });
  const text = await runCliCapture(['disconnect', '--all'], { env });
  expect(text.code).toBeNull();
  expect(text.stdout).toBe('No remote connections.\n');
});

test.each([
  ['--session', 'first'],
  ['--remote-config', 'remote.json'],
  ['--daemon-auth-token', 'typed-token'],
  ['--forget'],
])('refuses --all with %s before it releases anything', async (...flags) => {
  const { env, broker } = await twoBookings();
  const cwd = env.AGENT_DEVICE_STATE_DIR;
  fs.writeFileSync(path.join(cwd, 'remote.json'), '{}');
  const result = await runCliCapture([...disconnectAll, ...flags], { env, cwd });
  expect(result.code).toBe(1);
  const { error } = JSON.parse(result.stdout);
  expect(error.code).toBe('INVALID_ARGS');
  expect(error.message).toContain(flags[0]);
  expect(broker).not.toHaveBeenCalled();
  expect(readCloudConnection(at(env, 'first'))?.id).toBe(hostedDevice.id);
});
