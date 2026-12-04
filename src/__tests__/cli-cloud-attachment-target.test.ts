import { afterEach, expect, test, vi } from 'vitest';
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tvFrontDevice = {
  ...proxyFrontDevice,
  attach: { ...proxyFrontDevice.attach, target: 'tv' as const },
};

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
    reason: 'target_mismatch',
    stage: 'lease',
    target: 'mobile',
    granted: 'tv',
    cleanup: 'released',
  });
  expect(failed.calls.map(({ command }) => command)).toEqual(['lease_allocate', 'lease_release']);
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
        ? { ok: false, error: { code: 'COMMAND_FAILED', message: 'No device is free.' } }
        : await front(req),
  });
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.stdout).error.details).toMatchObject({
    stage: 'lease',
    cleanup: 'unconfirmed',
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
