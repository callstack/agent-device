import { afterEach, expect, test, vi } from 'vitest';
import {
  readRemoteConnectionState,
  removeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import type { DaemonResponse } from '@agent-device/daemon-client';
import { hostedReadinessReply, runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  proxyFrontDevice,
  stubCloudApi,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tvFrontDevice = {
  ...proxyFrontDevice,
  attach: { ...proxyFrontDevice.attach, target: 'tv' as const },
};

const plainTvDevice = { platform: 'ios', target: 'tv', kind: 'simulator', booted: true };

/** A hosted daemon without a proxy front: no lease, one booted TV device. */
async function plainTvDaemon(req: CapturedDaemonRequest): Promise<DaemonResponse> {
  if (req.command === 'devices') {
    return { ok: true, data: { devices: [{ ...plainTvDevice, id: 'tv-1', name: 'Apple TV' }] } };
  }
  return hostedReadinessReply(req) ?? { ok: true, data: {} };
}

function brokerCalls(fetchMock: ReturnType<typeof stubCloudApi>) {
  return fetchMock.mock.calls.map(([, init]) => init.method);
}

test('a TV attachment binds the connection, its lease and its commands to the TV target', async () => {
  const env = cloudEnv();
  stubCloudApi(tvFrontDevice);
  const front = withLeaseAllocation(undefined, { target: 'tv' });
  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code, connected.stdout).toBeNull();
  expect(connected.calls.map(({ command }) => command)).toEqual(['lease_allocate', 'settings']);
  expect(connected.calls[0]?.flags?.target).toBe('tv');
  expect(connected.calls[1]?.flags?.target).toBe('tv');
  expect(readRemoteConnectionState(locationOf(env))?.target).toBe('tv');

  const snapshot = await runCliCapture(['snapshot', '--json'], { env, sendToDaemon: front });
  expect(snapshot.code, snapshot.stdout).toBeNull();
  expect(snapshot.calls.find(({ command }) => command === 'snapshot')?.flags?.target).toBe('tv');
});

test('an attachment without a target binds the connection to mobile', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const connected = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: withLeaseAllocation(),
  });
  expect(connected.code, connected.stdout).toBeNull();
  expect(connected.calls[0]?.flags?.target).toBe('mobile');
  expect(readRemoteConnectionState(locationOf(env))?.target).toBe('mobile');
});

test('connect cloud --target succeeds when the attachment serves that target', async () => {
  const env = cloudEnv();
  stubCloudApi(tvFrontDevice);
  const connected = await runCliCapture([...connectArgs, '--target', 'tv'], {
    env,
    sendToDaemon: withLeaseAllocation(undefined, { target: 'tv' }),
  });
  expect(connected.code, connected.stdout).toBeNull();
  expect(readCloudConnection(locationOf(env))?.phase).toBe('committed');
});

test('connect cloud --target refuses an attachment for another target and ends its session', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(tvFrontDevice);
  const refused = await runCliCapture([...connectArgs, '--target', 'mobile'], {
    env,
    sendToDaemon: withLeaseAllocation(undefined, { target: 'tv' }),
  });
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    code: 'INVALID_ARGS',
    details: { target: 'mobile', supplied: 'tv', cleanup: 'released' },
  });
  expect(refused.calls).toEqual([]);
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test('connect --force --target reports an unknown active target when the connection state is missing', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(tvFrontDevice);
  const front = withLeaseAllocation(undefined, { target: 'tv' });
  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code, connected.stdout).toBeNull();
  removeRemoteConnectionState(location);

  const refused = await runCliCapture([...connectArgs, '--force', '--target', 'tv'], {
    env,
    sendToDaemon: front,
  });
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    code: 'INVALID_ARGS',
    details: { target: 'tv', active: 'unknown' },
  });
  expect(brokerCalls(broker)).toEqual(['POST']);
  expect(readCloudConnection(location)?.phase).toBe('committed');
});

test('a lease granted on another target fails connect before it commits', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: withLeaseAllocation(undefined, { target: 'tv' }),
  });
  expect(failed.code).toBe(1);
  const { error } = JSON.parse(failed.stdout);
  expect(error.message).toBe(
    'The hosted lease granted a tv device, but this connection is bound to mobile.',
  );
  expect(error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    stage: 'lease',
    target: 'mobile',
    granted: 'tv',
    cleanup: 'released',
  });
  // The connect releases the grant at once; its cleanup finds the lease already gone.
  expect(failed.calls.map(({ command }) => command)).toEqual([
    'lease_allocate',
    'lease_release',
    'lease_release',
  ]);
  expect(failed.calls[1]?.meta?.leaseId).toBe(failed.calls[0]?.meta?.leaseId);
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test('a lease failure whose cleanup is unconfirmed fences the session until disconnect or connect ends it', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(async () => new Response(null, { status: 503 }));
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_allocate'
        ? {
            ok: false,
            error: {
              code: 'COMMAND_FAILED',
              message: 'No device is free.',
              hint: 'Wait 23 s before retrying.',
              details: { retryAfterSeconds: 23 },
            },
          }
        : await front(req),
  });
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.stdout).error).toMatchObject({
    details: { stage: 'lease', cleanup: 'unconfirmed', retryAfterSeconds: 23 },
    hint: expect.stringMatching(/Wait 23 s before retrying.*disconnect/),
  });
  expect(readCloudConnection(location)).toMatchObject({ phase: 'closing', rollback: true });

  const blocked = await runCliCapture(['snapshot', '--json'], { env, sendToDaemon: front });
  expect(blocked.code).toBe(1);
  expect(blocked.calls).toEqual([]);
  const refusal = JSON.parse(blocked.stdout).error;
  expect(refusal.details.reason).toBe('cloud_connect_rollback_failed');
  expect(refusal.hint).toContain('disconnect --session <name>');

  const disconnected = await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();

  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code, connected.stdout).toBeNull();
  expect(readCloudConnection(location)?.phase).toBe('committed');
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE', 'DELETE', 'POST']);
});

test('connect finishes the cleanup that an unconfirmed lease failure left before it books again', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(async () => new Response(null, { status: 503 }));
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_allocate'
        ? { ok: false, error: { code: 'COMMAND_FAILED', message: 'No device is free.' } }
        : await front(req),
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');

  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code, connected.stdout).toBeNull();
  expect(readCloudConnection(location)?.phase).toBe('committed');
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE', 'DELETE', 'POST']);
});

const leaseExpired = {
  ok: false,
  error: { code: 'UNAUTHORIZED', message: 'Lease expired.', details: { reason: 'LEASE_EXPIRED' } },
} as const;

test('a repeat connect releases a replacement lease granted on another target', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  expect(
    (await runCliCapture(connectArgs, { env, sendToDaemon: withLeaseAllocation() })).code,
  ).toBeNull();
  const committedLease = readRemoteConnectionState(location)?.leaseId;

  const tvFront = withLeaseAllocation(undefined, { target: 'tv' });
  const retried = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'lease_heartbeat' ? leaseExpired : await tvFront(req),
  });
  expect(retried.code).toBe(1);
  expect(JSON.parse(retried.stdout).error.details).toMatchObject({
    reason: 'hosted_lease_grant_refused',
    stage: 'lease',
    granted: 'tv',
  });
  const allocate = retried.calls.find(({ command }) => command === 'lease_allocate');
  const release = retried.calls.find(({ command }) => command === 'lease_release');
  expect(allocate?.meta?.leaseId).toBeTypeOf('string');
  expect(release?.meta?.leaseId).toBe(allocate?.meta?.leaseId);
  // The front holds no lease once the call returns: the release took effect.
  const probe = await tvFront({ ...release!, command: 'lease_release' });
  expect(probe).toMatchObject({ ok: true, data: { released: false, absent: true } });
  expect(readRemoteConnectionState(location)?.leaseId).toBe(committedLease);
});

test.each([
  ['a revoked token', undefined],
  ['LEASE_SCOPE_REQUIRED', 'LEASE_SCOPE_REQUIRED'],
  ['LEASE_SCOPE_MISMATCH', 'LEASE_SCOPE_MISMATCH'],
])(
  'connect keeps a failed connect fenced when the front refuses its release for %s after an earlier broker end',
  async (_refusal, reason) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const broker = stubCloudApi(proxyFrontDevice);
    const front = withLeaseAllocation();
    const failed = await runCliCapture(connectArgs, {
      env,
      sendToDaemon: async (req) => {
        if (req.command === 'lease_allocate') {
          return { ok: false, error: { code: 'COMMAND_FAILED', message: 'No device is free.' } };
        }
        if (req.command === 'lease_release') {
          return { ok: false, error: { code: 'COMMAND_FAILED', message: 'Front unreachable.' } };
        }
        return await front(req);
      },
    });
    expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
    expect(readCloudConnection(location)).toMatchObject({ rollback: true, brokerReleased: true });

    // A refusal confirms neither the release nor the lease's absence.
    const refused = await runCliCapture(connectArgs, {
      env,
      sendToDaemon: async (req) =>
        req.command === 'lease_release'
          ? {
              ok: false,
              error: { code: 'UNAUTHORIZED', message: 'Refused.', details: { reason } },
            }
          : await front(req),
    });
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.details.cleanup).toBe('unconfirmed');
    expect(refused.calls.map(({ command }) => command)).toEqual(['lease_release']);
    expect(readCloudConnection(location)).toMatchObject({ rollback: true, brokerReleased: true });
    // No new booking starts while the earlier lease is unconfirmed.
    expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  },
);

test('a stalled off-target rollback release ends at the connect deadline and broker cleanup still runs', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  // A session that ends in 2 s ends the connect budget there, before the 5 s release cap.
  const broker = stubCloudApi({
    ...proxyFrontDevice,
    deadlineAt: new Date(Date.now() + 2_000).toISOString(),
  });
  const front = withLeaseAllocation(undefined, { target: 'tv' });
  let markStalled!: () => void;
  const stalled = new Promise<void>((resolve) => {
    markStalled = resolve;
  });
  let releases = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const connecting = runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req, options) => {
      if (req.command !== 'lease_release') return await front(req);
      // The connect cleanup retries the release by the proposed lease id.
      if (releases++ > 0) return { ok: true, data: { released: true } };
      markStalled();
      // The front never answers; only the request signal ends the wait.
      return await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        });
      });
    },
  });
  await stalled;
  await vi.advanceTimersByTimeAsync(2_500);
  const failed = await connecting;
  expect(failed.code).toBe(1);
  const { error } = JSON.parse(failed.stdout);
  expect(error.details).toMatchObject({
    reason: 'connect_timeout',
    stage: 'lease',
    leaseRollback: { released: false },
    cleanup: 'released',
  });
  expect(failed.calls.map(({ command }) => command)).toEqual([
    'lease_allocate',
    'lease_release',
    'lease_release',
  ]);
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
});

test('a lease release refused after a concurrent broker end keeps the failed connect fenced', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  let markDeleted!: () => void;
  const deleted = new Promise<void>((resolve) => {
    markDeleted = resolve;
  });
  broker
    .mockImplementationOnce(async () => Response.json(proxyFrontDevice, { status: 201 }))
    .mockImplementationOnce(async () => {
      markDeleted();
      return new Response(null, { status: 204 });
    });
  const front = withLeaseAllocation();
  const failed = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'lease_allocate') {
        return { ok: false, error: { code: 'COMMAND_FAILED', message: 'No device is free.' } };
      }
      if (req.command === 'lease_release') {
        // The broker ends the booking first, which revokes the attachment token.
        await deleted;
        return { ok: false, error: { code: 'UNAUTHORIZED', message: 'Token revoked.' } };
      }
      return await front(req);
    },
  });
  expect(JSON.parse(failed.stdout).error.details.cleanup).toBe('unconfirmed');
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toMatchObject({ rollback: true, brokerReleased: true });
  expect(readRemoteConnectionState(location)).not.toBeNull();
});

test.each([
  ['proxy-front', tvFrontDevice, withLeaseAllocation(undefined, { target: 'tv' })],
  [
    'plain daemon',
    { ...hostedDevice, attach: { ...hostedDevice.attach, target: 'tv' as const } },
    plainTvDaemon,
  ],
])(
  'a %s TV attachment refuses another command target and forwards its own',
  async (_kind, device, front) => {
    const env = cloudEnv();
    stubCloudApi(device);
    const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
    expect(connected.code, connected.stdout).toBeNull();

    const refused = await runCliCapture(['devices', '--target', 'mobile', '--json'], {
      env,
      sendToDaemon: front,
    });
    expect(JSON.parse(refused.stdout).error).toMatchObject({
      code: 'INVALID_ARGS',
      details: { target: 'mobile', supplied: 'tv' },
    });
    expect(refused.calls.map(({ command }) => command)).not.toContain('devices');

    const listed = await runCliCapture(['devices', '--json'], { env, sendToDaemon: front });
    expect(listed.code, listed.stdout).toBeNull();
    expect(listed.calls.find(({ command }) => command === 'devices')?.flags?.target).toBe('tv');
  },
);
