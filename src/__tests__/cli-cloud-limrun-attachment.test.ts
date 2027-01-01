import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { tryAcquireDaemonRegistration } from '@agent-device/daemon-contracts/daemon-registration-owner';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { withDiagnosticsScope } from '@agent-device/host-kit/diagnostics';
import {
  readRemoteConnectionState,
  removeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { bindCloudAttachment } from '../cli/connection/cloud-attachment.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { resolveCloudAdmission } from '../cli/connection/active-connection.ts';
import { hostedPluginDaemonDir } from '../cli/connection/cloud-plugin-attachment.ts';
import { runCliCapture } from './cli-capture.ts';
import { attachmentDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  stubCloudApi,
} from './cli-cloud-session.fixtures.ts';
import {
  args,
  limrunEnv,
  limrunLease,
  writeHostedDaemonRegistration,
} from './cli-cloud-limrun.fixtures.ts';

const { stop, requestExit } = vi.hoisted(() => ({
  stop: vi.fn(async () => undefined),
  requestExit: vi.fn(),
}));

vi.mock('@agent-device/daemon-contracts/daemon-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-contracts/daemon-process')>()),
  requestDaemonExit: requestExit,
}));

vi.mock('@agent-device/daemon-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-client')>()),
  stopRecordedDaemon: stop,
}));

vi.mock('@agent-device/plugins/store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agent-device/plugins/store')>();
  const { hostedLimrunStoreCandidates } = await import('./cli-cloud-limrun.fixtures.ts');
  return { ...original, storePluginCandidates: hostedLimrunStoreCandidates };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  stop.mockReset();
  requestExit.mockReset();
});

test.each([
  { version: undefined, accepts: ['agent-device-daemon'] },
  { version: 'old', accepts: ['agent-device-daemon'] },
  {
    version: 'current',
    accepts: ['agent-device-daemon', { kind: 'plugin', plugin: '@agent-device/limrun' }],
  },
  {
    version: 'alias',
    accepts: ['agent-device-daemon', { kind: 'plugin', plugin: 'other-provider' }],
  },
] as const)(
  'offers the installed packages that declare hosted attachment when plugin version is $version',
  async ({ version, accepts }) => {
    const mock = stubCloudApi();
    const result = await runCliCapture(args('ios'), { env: limrunEnv(version) });
    expect(result.code, result.stderr || result.stdout).toBeNull();
    expect(JSON.parse(String(mock.mock.calls[0]?.[1].body)).accepts).toEqual(accepts);
  },
);

test.each([
  { key: undefined, reason: 'cloud_api_key_required' },
  { key: 'other-account-api-key', reason: 'cloud_connection_credential_mismatch' },
])('leaves the hosted daemon and attachment untouched after $reason', async ({ key, reason }) => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const mock = stubCloudApi();
  mock.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  writeHostedDaemonRegistration(location);
  const attachment = fs.readFileSync(cloudAttachmentPath(location), 'utf8');
  const record = readCloudConnection(location);
  const result = await runCliCapture(['disconnect', '--json'], {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: key },
  });
  expect(JSON.parse(result.stdout).error.details.reason).toBe(reason);
  expect(readCloudConnection(location)).toEqual(record);
  expect(fs.readFileSync(cloudAttachmentPath(location), 'utf8')).toBe(attachment);
  expect(stop).not.toHaveBeenCalled();
  expect(mock.mock.calls).toHaveLength(1);
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(mock.mock.calls[1]?.[1].method).toBe('DELETE');
  expect(stop).toHaveBeenCalledOnce();
});

test('forget clears Limrun state when its daemon stop never confirms', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  const record = readCloudConnection(location)!;
  const state = readRemoteConnectionState(location)!;
  const daemonDir = hostedPluginDaemonDir(location, record);
  writeHostedDaemonRegistration(location);
  let markStopStarted!: () => void;
  const stopStarted = new Promise<void>((resolve) => {
    markStopStarted = resolve;
  });
  stop.mockImplementationOnce(async () => {
    markStopStarted();
    await new Promise<void>(() => {});
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  const forgetting = runCliCapture(
    ['disconnect', '--forget', '--session', location.session, '--json'],
    { env },
  );
  await stopStarted;
  await vi.advanceTimersByTimeAsync(2000);
  const result = await forgetting;
  expect(result.code, result.stdout).toBeNull();
  expect(JSON.parse(result.stdout).data).toMatchObject({ forgotten: true, released: false });
  expect(result.stderr).toContain(
    'A rental may still exist on the hosted broker until its deadline.',
  );
  expect(result.stderr).toContain('local daemon may still be running');
  expect(result.stderr).toContain('agent-device daemon stop --state-dir');
  expect(result.stderr).toContain(daemonDir);
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  expect(fs.existsSync(state.remoteConfigPath)).toBe(false);
  expect(fs.existsSync(resolveDaemonPaths(daemonDir).infoPath)).toBe(true);
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
});

test('expires remote daemon credentials without trying to stop a local daemon', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json(hostedDevice, { status: 201 }));
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const record = readCloudConnection(location)!;
  writeCloudConnection(location, { ...record, deadlineAt: new Date(0).toISOString() });
  removeRemoteConnectionState(location);
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);

  await resolveCloudAdmission({
    command: 'connect',
    usesSessions: true,
    stateDir: location.stateDir,
    host: createTestHostEnvironment({ env }),
    session: location.session,
    binding: undefined,
  });

  expect(stop).not.toHaveBeenCalled();
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
});

test('expiry removes a partially written pending attachment', async () => {
  const env = cloudEnv();
  const expired = locationOf(env);
  const liveEnv = { ...env, AGENT_DEVICE_SESSION: 'still-running' };
  const broker = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  expect((await runCliCapture(connectArgs, { env: liveEnv })).code).toBeNull();
  const record = readCloudConnection(expired)!;
  writeCloudConnection(expired, {
    ...record,
    phase: 'pending',
    deadlineAt: new Date(0).toISOString(),
  });
  removeRemoteConnectionState(expired);
  fs.writeFileSync(
    cloudAttachmentPath(expired),
    '{"kind":"agent-device-daemon","daemonAuthToken":"partial-fixture-token',
  );

  const run = await runCliCapture(['connection', 'status', '--json'], { env: liveEnv });

  expect(run.code).toBeNull();
  expect(run.stdout + run.stderr).not.toContain('partial-fixture-token');
  expect(fs.existsSync(cloudAttachmentPath(expired))).toBe(false);
  expect(fs.existsSync(cloudAttachmentPath(locationOf(liveEnv)))).toBe(true);
  expect(broker).toHaveBeenCalledTimes(2);
});

test.each(['valid', 'unreadable', 'missing'] as const)(
  'expiry retires the generation of a %s committed attachment without a saved binding',
  async (kind) => {
    const env = limrunEnv('current');
    const location = locationOf(env);
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
    expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
    writeHostedDaemonRegistration(location);
    const record = readCloudConnection(location)!;
    writeCloudConnection(location, {
      ...record,
      hostedLeaseId: 'a'.repeat(32),
      deadlineAt: new Date(0).toISOString(),
    });
    removeRemoteConnectionState(location);

    const sweep = () =>
      resolveCloudAdmission({
        command: 'connect',
        usesSessions: true,
        stateDir: location.stateDir,
        host: createTestHostEnvironment({ env }),
        session: location.session,
        binding: undefined,
      });
    const credential = cloudAttachmentPath(location);
    if (kind === 'unreadable') fs.writeFileSync(credential, '{');
    if (kind === 'missing') fs.rmSync(credential);
    const logPath = path.join(location.stateDir, 'expired-retirement.ndjson');
    stop.mockRejectedValueOnce(new Error('private retirement failure'));
    await withDiagnosticsScope({ debug: true, logPath }, sweep);
    const diagnostics = fs.readFileSync(logPath, 'utf8');
    expect(diagnostics).toContain('cloud_attachment_daemon_stop_unconfirmed');
    expect(diagnostics).toContain('Run agent-device disconnect again');
    expect(diagnostics).not.toContain('private retirement failure');
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        paths: expect.objectContaining({ baseDir: hostedPluginDaemonDir(location, record) }),
      }),
    );
    expect(fs.existsSync(credential)).toBe(kind !== 'missing');

    await sweep();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(credential)).toBe(false);
  },
);

test.each(['missing', 'session', 'generation'] as const)(
  'disconnect refuses to stop a daemon with a %s registration scope',
  async (mismatch) => {
    const env = limrunEnv('current');
    const location = locationOf(env);
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
    expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
    const record = readCloudConnection(location)!;
    writeHostedDaemonRegistration(
      location,
      mismatch === 'missing' ? null : { ...record, [mismatch]: 'unrelated' },
    );

    const result = await runCliCapture(['disconnect', '--json'], { env });

    expect(JSON.parse(result.stdout).error.details.reason).toBe(
      'cloud_attachment_daemon_stop_unconfirmed',
    );
    expect(stop).not.toHaveBeenCalled();
    expect(readCloudConnection(location)).toMatchObject({ phase: 'closing', brokerReleased: true });
  },
);

test('disconnect preserves recovery when a startup owns the lock before publishing a registration', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const mock = stubCloudApi();
  mock.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  const state = readRemoteConnectionState(location)!;
  const attached = await bindCloudAttachment({
    location,
    session: state.cloudSession!,
    host: createTestHostEnvironment({ env }),
    flags: { help: false, json: true, version: false },
  });
  const paths = resolveDaemonPaths(attached.daemonStateDir);
  fs.mkdirSync(paths.baseDir, { mode: 0o700 });
  const startup = await tryAcquireDaemonRegistration(paths);
  if (startup.status !== 'acquired') throw new Error('Could not hold the fixture startup lock.');
  try {
    expect(fs.existsSync(paths.infoPath)).toBe(false);
    const disconnect = await runCliCapture(['disconnect', '--json'], { env });
    expect(JSON.parse(disconnect.stdout).error?.details.reason).toBe(
      'cloud_attachment_daemon_stop_unconfirmed',
    );
    expect(readCloudConnection(location)).toMatchObject({
      phase: 'closing',
      brokerReleased: true,
      id: hostedDevice.id,
    });
    expect(stop).not.toHaveBeenCalled();
  } finally {
    await startup.owner.finish();
  }
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(mock.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1);
});

async function bookLimrunWithDaemon() {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  writeHostedDaemonRegistration(location);
  return { env, location };
}

function writeStaleV1Login(env: ReturnType<typeof limrunEnv>): void {
  const authDir = path.join(env.AGENT_DEVICE_STATE_DIR, 'auth');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(authDir, 'cli-session.json'),
    JSON.stringify({
      version: 1,
      id: 'stale-login',
      cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
      refreshCredential: 'stale-refresh-credential',
      createdAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
}

test.each(['stale-v1-login', 'unbound'] as const)(
  'local-only sweep of an expired Limrun booking (%s) removes its attachment without stopping its daemon',
  async (mode) => {
    const { env, location } = await bookLimrunWithDaemon();
    const record = readCloudConnection(location)!;
    const { accountBinding: _unbound, ...unbound } = record;
    writeCloudConnection(location, {
      ...(mode === 'unbound' ? unbound : record),
      deadlineAt: new Date(0).toISOString(),
    });
    if (mode === 'stale-v1-login') writeStaleV1Login(env);

    await runCliCapture(['connection', 'status', '--session', location.session, '--json'], {
      env: mode === 'stale-v1-login' ? { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined } : env,
    });

    expect(stop).not.toHaveBeenCalled();
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  },
);

test('a command never stops or waits for the daemon of another session, and a later one clears it', async () => {
  const { env, location } = await bookLimrunWithDaemon();
  const record = readCloudConnection(location)!;
  writeCloudConnection(location, { ...record, deadlineAt: new Date(0).toISOString() });
  const { infoPath, logPath } = resolveDaemonPaths(hostedPluginDaemonDir(location, record));
  const sweep = async () => {
    await resolveCloudAdmission({
      command: 'connection',
      usesSessions: true,
      stateDir: location.stateDir,
      host: createTestHostEnvironment({ env }),
      session: 'unrelated',
      binding: undefined,
    });
    return fs.existsSync(cloudAttachmentPath(location));
  };

  // A daemon that has just published its registration may still be starting.
  expect(await sweep()).toBe(true);
  expect(requestExit).not.toHaveBeenCalled();

  fs.utimesSync(infoPath, new Date(0), new Date(0));
  requestExit.mockResolvedValue('unverified');
  expect(await sweep()).toBe(true);
  expect(fs.existsSync(logPath)).toBe(false);

  requestExit.mockResolvedValue('requested');
  expect(await sweep()).toBe(true);
  expect(fs.readFileSync(logPath, 'utf8')).toContain('expired-booking-sweep');

  requestExit.mockResolvedValue('not-running');
  expect(await sweep()).toBe(false);
  expect(fs.existsSync(infoPath)).toBe(false);
  expect(stop).not.toHaveBeenCalled();
});

test('a command waits for the expired daemon of its own session', async () => {
  const { env, location } = await bookLimrunWithDaemon();
  const record = readCloudConnection(location)!;
  writeCloudConnection(location, { ...record, deadlineAt: new Date(0).toISOString() });

  await runCliCapture(['connection', 'status', '--session', location.session, '--json'], { env });

  expect(requestExit).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
});

test('forget with a stale v1 login clears a paired Limrun booking locally without stopping its daemon', async () => {
  const { env, location } = await bookLimrunWithDaemon();
  const daemonDir = hostedPluginDaemonDir(location, readCloudConnection(location)!);
  writeStaleV1Login(env);

  const forgotten = await runCliCapture(
    ['disconnect', '--forget', '--session', location.session, '--json'],
    { env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined } },
  );

  expect(forgotten.code, forgotten.stdout).toBeNull();
  expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true, released: false });
  expect(stop).not.toHaveBeenCalled();
  expect(forgotten.stderr).toContain('local daemon may still be running');
  expect(forgotten.stderr).toContain(daemonDir);
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
});

test.each(['--provider-os-version', '--os-version'])(
  'the booked Limrun runtime refuses %s before probing the guest',
  async (flag) => {
    const env = limrunEnv('current');
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
    const result = await runCliCapture([...args('ios'), '--vendor', 'limrun', flag, '18'], {
      env,
      sendToDaemon: attachmentDaemon(env),
    });
    expect(result.code, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'INVALID_ARGS',
      details: { provider: 'limrun', flags: ['--provider-os-version'], stage: 'lease' },
    });
    expect(result.calls.map(({ command }) => command)).toEqual(['lease_allocate']);
    expect(broker.mock.calls.at(-1)?.[1].method).toBe('DELETE');
  },
);
