import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { withDiagnosticsScope } from '@agent-device/host-kit/diagnostics';
import { AppError } from '@agent-device/kernel/errors';
import type { DaemonResponse } from '@agent-device/daemon-client';
import {
  readRemoteConnectionState,
  removeRemoteConnectionState,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { resolveHostedCloudAccess } from '../cli/connection/cloud-access.ts';
import { closeHostedGeneration } from '../cli/connection/cloud-connect.ts';
import {
  cloudEnv,
  connectArgs,
  locationOf,
  proxyFrontDevice,
  stubCloudApi,
  timeOutAllocation,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const failure = (code: string, message: string): DaemonResponse => ({
  ok: false,
  error: { code, message },
});

const leaseExpired: DaemonResponse = {
  ok: false,
  error: { code: 'UNAUTHORIZED', message: 'Lease expired.', details: { reason: 'LEASE_EXPIRED' } },
};

function brokerCalls(fetchMock: ReturnType<typeof stubCloudApi>) {
  return fetchMock.mock.calls.map(([, init]) => init.method);
}

function signal() {
  let fire!: () => void;
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fire, fired };
}

/** A release the front never answers: only the request signal ends it. */
function stalledRelease(options: { signal?: AbortSignal } | undefined) {
  const abort = options?.signal;
  return new Promise<DaemonResponse>((_resolve, reject) => {
    abort?.addEventListener('abort', () => reject(abort.reason), { once: true });
  });
}

test('the off-target rollback release ends at its own cap while the connect budget is open', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation(undefined, { target: 'tv' });
  const stalled = signal();
  let releases = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const connecting = runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req, options) => {
      if (req.command !== 'lease_release') return await front(req);
      if (releases++ > 0) return { ok: true, data: { released: true } };
      stalled.fire();
      return await stalledRelease(options);
    },
  });
  await stalled.fired;
  // Far inside the 300 s connect budget: only the release cap can end the wait.
  await vi.advanceTimersByTimeAsync(5_001);
  const failed = await connecting;
  const { error } = JSON.parse(failed.stdout);
  expect(error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    stage: 'lease',
    leaseRollback: { released: false },
    cleanup: 'released',
  });
  // The cleanup releases the lease that the rollback could not confirm.
  expect(failed.calls.map(({ command }) => command)).toEqual([
    'lease_allocate',
    'lease_release',
    'lease_release',
  ]);
  expect(failed.calls[2]?.meta?.leaseId).toBe(failed.calls[0]?.meta?.leaseId);
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
});

test('connect cleanup starts the lease release and the broker end before either settles', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  const releaseStarted = signal();
  const deleteStarted = signal();
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(async () => {
      deleteStarted.fire();
      await releaseStarted.fired;
      return new Response(null, { status: 204 });
    });
  const front = withLeaseAllocation();
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'lease_allocate') return failure('COMMAND_FAILED', 'No device is free.');
      if (req.command === 'lease_release') {
        releaseStarted.fire();
        await deleteStarted.fired;
        return { ok: true, data: { released: false, absent: true } };
      }
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('released');
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
});

test('a refused lease release with a failed broker end leaves cleanup unconfirmed', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(async () => new Response(null, { status: 503 }));
  const front = withLeaseAllocation();
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'lease_allocate') return failure('COMMAND_FAILED', 'No device is free.');
      if (req.command === 'lease_release') return failure('UNAUTHORIZED', 'Token revoked.');
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  const record = readCloudConnection(location);
  expect(record?.phase).toBe('closing');
  expect(record?.brokerReleased).toBeUndefined();
});

/** A connect whose allocation fails, so its cleanup runs; `deleteResponse` answers the DELETE. */
async function failedConnect(
  env: ReturnType<typeof cloudEnv>,
  deleteResponse: () => Promise<Response>,
) {
  const broker = stubCloudApi(proxyFrontDevice);
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(deleteResponse);
  const front = withLeaseAllocation();
  const result = runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'lease_allocate') return failure('COMMAND_FAILED', 'No device is free.');
      if (req.command === 'lease_release') return { ok: true, data: { released: true } };
      return await front(req);
    },
  });
  return { broker, result };
}

test('a broker end that settles after the cleanup cap writes nothing', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const deleteStarted = signal();
  let answer!: (response: Response) => void;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { result } = await failedConnect(env, async () => {
    deleteStarted.fire();
    return await new Promise<Response>((resolve) => {
      answer = resolve;
    });
  });
  await deleteStarted.fired;
  await vi.advanceTimersByTimeAsync(15_001);
  const failed = await result;
  vi.useRealTimers();
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  expect(readCloudConnection(location)?.brokerReleased).toBeUndefined();

  // The caller has left the lock: the late confirmation is dropped, not saved.
  answer(new Response(null, { status: 204 }));
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const record = readCloudConnection(location);
  expect(record?.phase).toBe('closing');
  expect(record?.brokerReleased).toBeUndefined();
});

test('connect --force on a leftover closing record keeps the cleanup reason and the forget hint', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const first = await failedConnect(env, async () => new Response(null, { status: 503 }));
  expect(JSON.parse((await first.result).stdout).error.details.cleanup).toBe('unconfirmed');
  expect(readCloudConnection(location)?.phase).toBe('closing');
  vi.unstubAllGlobals();

  const broker = stubCloudApi(proxyFrontDevice);
  broker.mockImplementationOnce(async () => new Response(null, { status: 404 }));
  const forced = await runCliCapture([...connectArgs, '--force'], {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release'
        ? { ok: true, data: { released: true } }
        : failure('COMMAND_FAILED', 'Unexpected request.'),
  });
  const { error } = JSON.parse(forced.stdout);
  expect(error.details).toMatchObject({
    reason: 'cloud_session_not_found',
    cleanup: 'unconfirmed',
  });
  expect(error.hint).toContain('disconnect --forget');
  // No new session starts while the old one is unconfirmed.
  expect(brokerCalls(broker)).toEqual(['DELETE']);
  expect(readCloudConnection(location)?.phase).toBe('closing');
});

test('an ordinary command refuses and releases a replacement grant on another target', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  expect(
    (await runCliCapture(connectArgs, { env, sendToDaemon: withLeaseAllocation() })).code,
  ).toBeNull();
  const saved = readRemoteConnectionState(location);

  // The saved lease expired; the front grants its replacement on a TV device.
  const tvFront = withLeaseAllocation(undefined, { target: 'tv' });
  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
    env,
    sendToDaemon: async (req) => (req.command === 'lease_heartbeat' ? leaseExpired : tvFront(req)),
  });
  expect(JSON.parse(opened.stdout).error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    target: 'mobile',
    granted: 'tv',
  });
  const commands = opened.calls.map(({ command }) => command);
  expect(commands).not.toContain('open');
  const grant = opened.calls.find(({ command }) => command === 'lease_allocate');
  const release = opened.calls.find(({ command }) => command === 'lease_release');
  expect(release?.meta?.leaseId).toBe(grant?.meta?.leaseId);
  // Nothing of the TV grant is saved on the mobile connection.
  const state = readRemoteConnectionState(location);
  expect(String(state?.deviceKey)).not.toMatch(/:tv:/);
  expect(state?.deviceKey).toBe(saved?.deviceKey);
});

test('connect --force to another target keeps the committed booking', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: front })).code).toBeNull();
  const committed = readCloudConnection(location);

  const broker = stubCloudApi(proxyFrontDevice);
  const forced = await runCliCapture([...connectArgs, '--force', '--target', 'tv'], {
    env,
    sendToDaemon: front,
  });
  const { error } = JSON.parse(forced.stdout);
  expect(error.code).toBe('INVALID_ARGS');
  expect(error.details).toMatchObject({ target: 'tv', active: 'mobile' });
  expect(error.hint).toContain('disconnect');
  // Refused before teardown: no broker call, no lease release.
  expect(brokerCalls(broker)).toEqual([]);
  expect(forced.calls.map(({ command }) => command)).not.toContain('lease_release');
  expect(readCloudConnection(location)).toEqual(committed);
  expect(readRemoteConnectionState(location)?.target).toBe('mobile');
});

test('a late lookup cannot overwrite another generation or start a broker stop', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  const closing = await timeOutAllocation(env, broker);
  const access = await resolveHostedCloudAccess({ stateDir: location.stateDir, env });
  const abandoned = new AbortController();
  const lookup = Promise.withResolvers<Response>();
  const started = signal();
  broker.mockImplementationOnce(async () => {
    started.fire();
    return await lookup.promise;
  });
  const cleanup = closeHostedGeneration(location, access, async () => {}, abandoned.signal);
  await started.fired;
  abandoned.abort();
  const replacement = { ...closing, generation: 'replacement' };
  writeCloudConnection(location, replacement);
  lookup.resolve(Response.json({ id: proxyFrontDevice.id, state: 'allocating' }));
  expect(await cleanup).toMatchObject({ kind: 'unconfirmed' });
  expect(brokerCalls(broker)).toEqual(['POST', 'GET', 'GET']);
  expect(readCloudConnection(location)).toEqual(replacement);
});

test('a broker end that fails after the cleanup cap is logged, not saved', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const first = await failedConnect(env, async () => new Response(null, { status: 503 }));
  expect(JSON.parse((await first.result).stdout).error.details.cleanup).toBe('unconfirmed');
  const leftover = readCloudConnection(location);
  vi.unstubAllGlobals();

  const broker = stubCloudApi(proxyFrontDevice);
  const deleteStarted = signal();
  let answer!: (response: Response) => void;
  broker.mockImplementationOnce(async () => {
    deleteStarted.fire();
    return await new Promise<Response>((resolve) => {
      answer = resolve;
    });
  });
  const access = await resolveHostedCloudAccess({ stateDir: location.stateDir, env });
  const abandoned = new AbortController();
  const logPath = path.join(location.stateDir, 'late-close.ndjson');
  await withDiagnosticsScope({ debug: true, logPath }, async () => {
    const closing = closeHostedGeneration(location, access, async () => {}, abandoned.signal);
    await deleteStarted.fired;
    // The caller gives up first; the broker refuses afterwards.
    abandoned.abort();
    answer(new Response(null, { status: 503 }));
    expect(await closing).toMatchObject({ kind: 'unconfirmed' });
  });
  const logged = fs.readFileSync(logPath, 'utf8');
  expect(logged).toContain('hosted_close_late_result');
  expect(logged).toContain('"broker":{"outcome":"failed","code":"COMMAND_FAILED","status":503}');
  expect(readCloudConnection(location)).toEqual(leftover);
});

/**
 * A front whose allocation reply carries `deviceKey` as given, omitted when undefined. It confirms
 * every release, so only the client's own check can refuse the grant.
 */
function frontNaming(deviceKey: (granted: string) => string | undefined) {
  const front = withLeaseAllocation();
  let udid: string | undefined;
  return async (req: Parameters<typeof front>[0]): Promise<DaemonResponse> => {
    if (req.command === 'lease_release') return { ok: true, data: { released: true } };
    // The by-spec retry resolves the device locally, then allocates that exact device.
    if (req.command === 'devices' && udid) {
      const device = { platform: 'ios', target: 'mobile', kind: 'simulator', booted: true };
      return { ok: true, data: { devices: [{ ...device, id: udid, name: 'iPhone 16' }] } };
    }
    const reply = await front(req);
    if (req.command !== 'lease_allocate' || !reply.ok) return reply;
    const lease = (reply.data as { lease: Record<string, unknown> }).lease;
    udid = String(lease.deviceKey).split(':')[2];
    const key = deviceKey(String(lease.deviceKey));
    const { deviceKey: _omitted, ...rest } = lease;
    return { ...reply, data: { ...reply.data, lease: key ? { ...rest, deviceKey: key } : rest } };
  };
}

test.each([
  ['names no device', () => undefined],
  [
    'names an unknown platform on the bound target',
    (key: string) => key.replace(/^ios:/, 'gameboy:'),
  ],
])('connect refuses a hosted lease reply that %s and releases it', async (_name, deviceKey) => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const failed = await runCliCapture(connectArgs, { env, sendToDaemon: frontNaming(deviceKey) });
  const { error } = JSON.parse(failed.stdout);
  expect(error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    target: 'mobile',
    cleanup: 'released',
  });
  expect(error.details.granted).toBeUndefined();
  // Every grant, including an exact-device retry of a keyless one, is released.
  const granted = failed.calls.filter(({ command }) => command === 'lease_allocate');
  const released = failed.calls.filter(({ command }) => command === 'lease_release');
  expect(granted.length).toBeGreaterThan(0);
  for (const grant of granted) {
    expect(released.map((call) => call.meta?.leaseId)).toContain(grant.meta?.leaseId);
  }
  expect(readCloudConnection(location)).toBeNull();
});

test('disconnect keeps a failed connect fenced until its lease release is confirmed', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const unreachable = failure('COMMAND_FAILED', 'Front unreachable.');
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      // The readiness read fails after the grant, and no release reaches the front.
      if (req.command === 'settings') return failure('COMMAND_FAILED', 'Probe failed.');
      if (req.command === 'lease_release') return unreachable;
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  const grant = failed.calls.find(({ command }) => command === 'lease_allocate');

  const refused = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) => (req.command === 'lease_release' ? unreachable : front(req)),
  });
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error.details).toMatchObject({
    reason: 'cloud_connect_rollback_failed',
    cleanup: 'unconfirmed',
  });
  expect(readCloudConnection(location)?.phase).toBe('closing');
  expect(readRemoteConnectionState(location)).not.toBeNull();

  const ended = await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front });
  expect(ended.code, ended.stdout).toBeNull();
  const release = ended.calls.find(({ command }) => command === 'lease_release');
  expect(release?.meta?.leaseId).toBe(grant?.meta?.leaseId);
  expect(readCloudConnection(location)).toBeNull();
});

test('disconnect releases the proposed lease of a connect whose allocate reply was lost', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(async () => new Response(null, { status: 503 }));
  const front = withLeaseAllocation();
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'lease_allocate') {
        // The front grants the lease, but its reply never reaches the client.
        await front(req);
        return failure('COMMAND_FAILED', 'The connection was reset.');
      }
      if (req.command === 'lease_release') return failure('COMMAND_FAILED', 'Front unreachable.');
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  const proposed = failed.calls[0]?.meta?.leaseId;
  expect(readRemoteConnectionState(location)?.leaseId).toBeUndefined();

  const released: unknown[] = [];
  const ended = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) => {
      if (req.command !== 'lease_release') return await front(req);
      released.push(req.meta?.leaseId);
      return { ok: true, data: { released: true } };
    },
  });
  expect(ended.code, ended.stdout).toBeNull();
  expect(released).toEqual([proposed]);
  expect(readCloudConnection(location)).toBeNull();
});

/** A connect that fails after its grant, with every lease release unanswered: it stays fenced. */
async function fencedConnect(env: ReturnType<typeof cloudEnv>) {
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'settings') return failure('COMMAND_FAILED', 'Probe failed.');
      if (req.command === 'lease_release') return failure('COMMAND_FAILED', 'Front unreachable.');
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  return front;
}

test.each(['connect', 'disconnect'])(
  '%s persists confirmed lease release before a failed local unlink',
  async (owner) => {
    const env = cloudEnv();
    const location = locationOf(env);
    await fencedConnect(env);
    const attachment = cloudAttachmentPath(location);
    const record = path.join(path.dirname(attachment), 'record.json');
    const remove = fs.rmSync;
    const unlink = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === record) throw Object.assign(new Error('Cannot remove record'), { code: 'EIO' });
      remove(file, options);
    });
    const first = await runCliCapture(
      owner === 'connect' ? connectArgs : ['disconnect', '--json'],
      {
        env,
        defaultResponse: { ok: true, data: { released: true } },
      },
    );
    unlink.mockRestore();
    expect(first.code).toBe(1);
    expect(first.calls.map((call) => call.command)).toEqual(['lease_release']);
    expect(fs.existsSync(attachment)).toBe(false);
    expect(readRemoteConnectionState(location)).toBeNull();
    expect(readCloudConnection(location)).toMatchObject({
      brokerReleased: true,
      leaseReleased: true,
      rollback: true,
    });
    const broker = stubCloudApi();
    const retry = await runCliCapture(
      owner === 'connect' ? ['disconnect', '--json'] : connectArgs,
      { env },
    );
    expect(retry.code, retry.stdout).toBeNull();
    expect(retry.calls.map((call) => call.command)).not.toContain('lease_release');
    expect(brokerCalls(broker)).toEqual(owner === 'connect' ? [] : ['POST']);
  },
);

test('an unbound proposal without state or attachment needs explicit local forget', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  await fencedConnect(env);
  const {
    accountBinding: _account,
    brokerReleased: _released,
    rollback: _rollback,
    ...record
  } = readCloudConnection(location)!;
  writeCloudConnection(location, { ...record, deadlineAt: new Date(0).toISOString() });
  removeRemoteConnectionState(location);
  fs.rmSync(cloudAttachmentPath(location));
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json({ id: record.id, state: 'settled' }));
  const refused = await runCliCapture(['disconnect', '--json'], { env });
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_connect_rollback_failed');
  expect(readCloudConnection(location)).toMatchObject({ rollback: true, brokerReleased: true });
  const forgotten = await runCliCapture(
    ['disconnect', '--forget', '--session', location.session, '--json'],
    { env },
  );
  expect(forgotten.code, forgotten.stdout).toBeNull();
  expect(readCloudConnection(location)).toBeNull();
  expect(brokerCalls(broker)).toEqual(['GET']);
});

test('an expired rollback retains the grant until the front confirms release', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  await fencedConnect(env);
  const granted = readRemoteConnectionState(location)!.leaseId;
  expect(granted).toBeTruthy();
  const expired = {
    ...readCloudConnection(location)!,
    hostedLeaseId: 'different-proposal',
    deadlineAt: new Date(0).toISOString(),
  };
  writeCloudConnection(location, expired);
  const file = cloudAttachmentPath(location);
  const attachment = fs.readFileSync(file);
  const disconnect = (released: boolean) =>
    runCliCapture(['disconnect', '--json'], {
      env,
      defaultResponse: { ok: true, data: { released } },
    });
  const refused = await disconnect(false);
  expect(refused.code).toBe(1);
  expect(refused.calls.map((call) => call.meta?.leaseId)).toEqual([granted]);
  expect(fs.readFileSync(file)).toEqual(attachment);
  fs.rmSync(file);
  const missing = await disconnect(true);
  expect(JSON.parse(missing.stdout).error.details.reason).toBe('cloud_connect_rollback_failed');
  expect(readCloudConnection(location)).toEqual(expired);
  fs.writeFileSync(file, attachment, { mode: 0o600 });
  const ended = await disconnect(true);
  expect(ended.code, ended.stdout).toBeNull();
  expect(ended.calls.map((call) => call.meta?.leaseId)).toEqual([granted]);
  expect(readCloudConnection(location)).toBeNull();
  expect(fs.existsSync(file)).toBe(false);
});

test.each(['LEASE_SCOPE_REQUIRED', 'LEASE_SCOPE_MISMATCH'])(
  'disconnect keeps a failed connect fenced when the front refuses the release with %s',
  async (reason) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const front = await fencedConnect(env);
    const refused = await runCliCapture(['disconnect', '--json'], {
      env,
      sendToDaemon: async (req) =>
        req.command === 'lease_release'
          ? { ok: false, error: { code: 'UNAUTHORIZED', message: 'Refused.', details: { reason } } }
          : await front(req),
    });
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.details).toMatchObject({
      reason: 'cloud_connect_rollback_failed',
      releaseReason: reason,
      cleanup: 'unconfirmed',
    });
    expect(readCloudConnection(location)?.rollback).toBe(true);
    expect(readRemoteConnectionState(location)).not.toBeNull();
  },
);

test('disconnect marks a pending connect it closes, so a retry keeps the connect fence', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const front = await fencedConnect(env);
  // A connect that stopped before its own cleanup leaves a pending record without the marker.
  const { rollback: _marker, ...leftover } = readCloudConnection(location)!;
  writeCloudConnection(location, {
    ...leftover,
    phase: 'pending',
    deadlineAt: new Date(0).toISOString(),
  });
  const unconfirmed = async (req: Parameters<typeof front>[0]): Promise<DaemonResponse> =>
    req.command === 'lease_release' ? { ok: true, data: { released: false } } : await front(req);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = await runCliCapture(['disconnect', '--json'], {
      env,
      sendToDaemon: unconfirmed,
    });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_connect_rollback_failed');
    expect(refused.calls.map((call) => call.command)).toEqual(['lease_release']);
    expect(readCloudConnection(location)).toMatchObject({ phase: 'closing', rollback: true });
  }
});

test('disconnect fences a markerless failed connect from an earlier build until its proposed lease ends', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'lease_allocate') return failure('COMMAND_FAILED', 'No device is free.');
      if (req.command === 'lease_release') return failure('COMMAND_FAILED', 'Front unreachable.');
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  const proposed = failed.calls[0]?.meta?.leaseId;
  expect(readRemoteConnectionState(location)?.leaseId).toBeUndefined();
  // An earlier 0.22 build closed the failed connect without the rollback marker.
  const { rollback: _marker, ...leftover } = readCloudConnection(location)!;
  writeCloudConnection(location, { ...leftover, deadlineAt: new Date(0).toISOString() });

  const refused = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release' ? { ok: true, data: { released: false } } : await front(req),
  });
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_connect_rollback_failed');
  expect(refused.calls.map((call) => call.meta?.leaseId)).toEqual([proposed]);
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
  expect(readCloudConnection(location)).toMatchObject({ phase: 'closing', rollback: true });
  expect(readRemoteConnectionState(location)).not.toBeNull();

  const released: unknown[] = [];
  const ended = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) => {
      if (req.command !== 'lease_release') return await front(req);
      released.push(req.meta?.leaseId);
      return { ok: true, data: { released: true } };
    },
  });
  expect(ended.code, ended.stdout).toBeNull();
  expect(released).toEqual([proposed]);
  expect(readCloudConnection(location)).toBeNull();
});

test('disconnect retried after a stop keeps the committed best-effort lease release', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: front })).code).toBeNull();
  // A disconnect ended the booking and marked the record closing, then stopped before the release.
  const committed = readCloudConnection(location)!;
  writeCloudConnection(location, { ...committed, phase: 'closing', brokerReleased: true });

  const ended = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release' ? { ok: true, data: { released: false } } : await front(req),
  });
  expect(ended.code, ended.stdout).toBeNull();
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test('a retried committed disconnect whose lease ended keeps the best-effort teardown', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: front })).code).toBeNull();
  // The lease ended under the committed connection; the receipt was already delivered.
  const { receipt: _receipt, target: _target, ...committed } = readCloudConnection(location)!;
  const { leaseId: _leaseId, ...state } = readRemoteConnectionState(location)!;
  writeRemoteConnectionState({
    stateDir: location.stateDir,
    state: { ...state, endedLeaseId: committed.hostedLeaseId },
  });
  writeCloudConnection(location, { ...committed, phase: 'closing', brokerReleased: true });

  const ended = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release' ? { ok: true, data: { released: false } } : await front(req),
  });
  expect(ended.code, ended.stdout).toBeNull();
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test('connect cleanup releases a refused grant by its own id when the front answered another', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  const tvFront = withLeaseAllocation(undefined, { target: 'tv' });
  const granted = 'b'.repeat(32);
  const releases: unknown[] = [];
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      // The front answers the proposed id with a grant of its own, on a TV device.
      if (req.command === 'lease_allocate') {
        return await tvFront({ ...req, meta: { ...req.meta, leaseId: granted } });
      }
      if (req.command === 'lease_release') {
        releases.push(req.meta?.leaseId);
        // The rollback release of the refused grant fails; the cleanup's is answered.
        if (releases.length === 1) return failure('COMMAND_FAILED', 'Front unreachable.');
      }
      return await tvFront(req);
    },
  });
  const proposed = failed.calls.find(({ command }) => command === 'lease_allocate')?.meta?.leaseId;
  expect(proposed).not.toBe(granted);
  expect(JSON.parse(failed.stdout).error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    leaseRollback: { released: false },
    cleanup: 'released',
  });
  // The cleanup confirmed the refused grant itself, not the proposed id the front never held.
  expect(releases).toEqual([granted, granted]);
  expect(readCloudConnection(location)).toBeNull();
});

// Code-shaped, as an attachment credential may be: only recognized values may be reported.
const ECHO = 'echoed_attachment_credential';
const echoingRelease: DaemonResponse = {
  ok: false,
  error: {
    code: ECHO,
    message: `Release refused for ${ECHO}.`,
    details: { reason: ECHO, status: 409, token: ECHO, hint: `Retry with ${ECHO}.` },
  },
};

test('a leftover cleanup failure reports only recognized codes and the status', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  await fencedConnect(env);
  const forced = await runCliCapture([...connectArgs, '--force'], {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release' ? echoingRelease : failure('COMMAND_FAILED', 'Unexpected.'),
  });
  expect(forced.stdout).not.toContain(ECHO);
  expect(forced.stderr).not.toContain(ECHO);
  const { error } = JSON.parse(forced.stdout);
  expect(error.code).toBe('COMMAND_FAILED');
  expect(error.details).toMatchObject({
    reason: 'cloud_connect_rollback_failed',
    status: 409,
    cleanup: 'unconfirmed',
  });
  expect(readCloudConnection(location)?.phase).toBe('closing');
});

test('a late cleanup failure is logged without the text the front sent', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const first = await failedConnect(env, async () => new Response(null, { status: 503 }));
  expect(JSON.parse((await first.result).stdout).error.details.cleanup).toBe('unconfirmed');
  vi.unstubAllGlobals();

  const broker = stubCloudApi(proxyFrontDevice);
  broker.mockImplementationOnce(async () => new Response(null, { status: 204 }));
  const access = await resolveHostedCloudAccess({ stateDir: location.stateDir, env });
  const abandoned = new AbortController();
  const logPath = path.join(location.stateDir, 'late-echo.ndjson');
  await withDiagnosticsScope({ debug: true, logPath }, async () => {
    const closing = closeHostedGeneration(
      location,
      access,
      async () => {
        abandoned.abort();
        throw new AppError(ECHO, `Release refused for ${ECHO}.`, { reason: ECHO, token: ECHO });
      },
      abandoned.signal,
    );
    expect(await closing).toMatchObject({ kind: 'unconfirmed' });
  });
  const logged = fs.readFileSync(logPath, 'utf8');
  expect(logged).toContain('hosted_close_late_result');
  expect(logged).toContain('"lease":{"outcome":"failed","code":"COMMAND_FAILED"}');
  expect(logged).not.toContain(ECHO);
});

test('a hosted rollback release keeps none of the text the front sent', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  // The grant names a TV device, so the client refuses it and releases it at once.
  const front = withLeaseAllocation(undefined, { target: 'tv' });
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_release'
        ? failure('COMMAND_FAILED', `Release refused for ${ECHO}.`)
        : await front(req),
  });
  expect(failed.stdout).not.toContain(ECHO);
  expect(failed.stderr).not.toContain(ECHO);
  expect(JSON.parse(failed.stdout).error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    leaseRollback: { released: false, releaseCode: 'COMMAND_FAILED' },
  });
});
