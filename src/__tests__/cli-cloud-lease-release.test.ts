import { afterEach, expect, test, vi } from 'vitest';
import type { DaemonResponse } from '@agent-device/daemon-client';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { runCliCapture } from './cli-capture.ts';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import {
  cloudEnv,
  connectArgs,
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
    reason: 'target_mismatch',
    stage: 'lease',
    leaseRollback: { released: false },
    cleanup: 'released',
  });
  // The cleanup releases the scope that the rollback could not confirm.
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

test('a refused lease release with a failed broker end leaves cleanup unconfirmed and the scope saved', async () => {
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
  expect(record?.brokerReleased).toBeUndefined();
  expect(record?.leaseReleases?.map(({ leaseId }) => leaseId)).toEqual([record?.hostedLeaseId]);
});

test('a replacement TV grant whose rollback timed out on a repeat connect is released by disconnect', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubCloudApi(proxyFrontDevice);
  expect(
    (await runCliCapture(connectArgs, { env, sendToDaemon: withLeaseAllocation() })).code,
  ).toBeNull();

  const tvFront = withLeaseAllocation(undefined, { target: 'tv' });
  const stalled = signal();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const retrying = runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req, options) => {
      if (req.command === 'lease_heartbeat') return leaseExpired;
      if (req.command !== 'lease_release') return await tvFront(req);
      stalled.fire();
      return await stalledRelease(options);
    },
  });
  await stalled.fired;
  await vi.advanceTimersByTimeAsync(5_001);
  const retried = await retrying;
  vi.useRealTimers();
  expect(JSON.parse(retried.stdout).error.details).toMatchObject({
    reason: 'target_mismatch',
    leaseRollback: { released: false },
  });
  const grant = retried.calls.find(({ command }) => command === 'lease_allocate');
  expect(grant?.meta?.leaseId).toBeTypeOf('string');

  const disconnected = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: tvFront,
  });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  const release = disconnected.calls.find(({ command }) => command === 'lease_release');
  expect(release?.meta?.leaseId).toBe(grant?.meta?.leaseId);
  // The release names the TV device the grant was saved under.
  expect(String(release?.meta?.deviceKey)).toMatch(/^ios:tv:/);
  // The front holds nothing once disconnect returns.
  expect(await tvFront({ ...release!, command: 'lease_release' })).toMatchObject({
    ok: true,
    data: { released: false, absent: true },
  });
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test('a proposed lease whose allocate reply was lost is released by disconnect after a failed cleanup', async () => {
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
  expect(proposed).toBeTypeOf('string');
  expect(readRemoteConnectionState(location)?.leaseId).toBeUndefined();

  const released: unknown[] = [];
  const disconnected = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async (req) => {
      if (req.command !== 'lease_release') return await front(req);
      released.push(req.meta?.leaseId);
      return { ok: true, data: { released: true } };
    },
  });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(released).toEqual([proposed]);
  expect(brokerCalls(broker)).toEqual(['POST', 'DELETE', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});
