import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import * as retry from '@agent-device/host-kit/retry';
import * as hostFiles from '@agent-device/host-kit/file';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { connectCommand } from '../cli/commands/connection.ts';
import * as sessions from '../cli/connection/command-connection.ts';
import { readCloudCaller } from '../cli/connection/cloud-access.ts';
import * as plugins from '../cli/connection/device-router-plugins.ts';
import { createTestClient } from './remote-connection.fixtures.ts';
import {
  readRemoteConnectionState,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import {
  cloudAttachmentPath,
  takePendingConnect,
  watchPendingConnect,
  withConnectionLock,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  postKey,
  proxyFrontDevice,
  stubCloudApi,
  timeOutNextCreate,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([
  { failure: 'account-scoped 404', reply: Response.json({ error: 'not_found' }, { status: 404 }) },
  { failure: 'generic 404', reply: new Response('<h1>Not Found</h1>', { status: 404 }) },
  { failure: '401', reply: new Response(null, { status: 401 }) },
  { failure: '503', reply: new Response(null, { status: 503 }) },
  { failure: 'network error' },
  {
    failure: '409 with a live session',
    reply: new Response(null, { status: 409 }),
    session: { id: hostedDevice.id, state: 'running' },
  },
  {
    failure: '409 with a different settled session',
    reply: new Response(null, { status: 409 }),
    session: { id: '00000000-0000-4000-8000-000000000002', state: 'settled' },
  },
])('disconnect retains ownership after $failure', async ({ reply, session }) => {
  const env = cloudEnv();
  const location = locationOf(env);
  const fetchMock = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const record = readCloudConnection(location);
  const connection = readRemoteConnectionState(location);
  expect(record).toMatchObject({ phase: 'committed', id: hostedDevice.id });
  expect(connection?.cloudSession?.id).toBe(hostedDevice.id);

  if (reply) fetchMock.mockResolvedValueOnce(reply);
  else fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  if (session) fetchMock.mockResolvedValueOnce(Response.json(session));
  const refused = await runCliCapture(['disconnect', '--json'], { env });
  expect(refused.code).toBe(1);
  const { error } = JSON.parse(refused.stdout);
  expect(error.hint).toMatch(/retry.*disconnect --forget/i);
  if (reply?.status === 404) {
    expect(error.details).toMatchObject({ reason: 'cloud_session_not_found', status: 404 });
    expect(error.cause).toBeUndefined();
  }
  expect(readCloudConnection(location)).toEqual(record);
  expect(readRemoteConnectionState(location)).toEqual(connection);

  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [init.method, url.pathname])).toEqual(
    ['DELETE', ...(session ? ['GET'] : []), 'DELETE'].map((method) => [
      method,
      `/v1/sessions/${hostedDevice.id}`,
    ]),
  );
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test.each(['DELETE', 'GET'] as const)(
  'disconnect resumes local cleanup if the closing write fails after release confirmed by %s',
  async (confirmation) => {
    const charge = { status: 'final', usd: 0.16, usdMicros: '160000', billedSeconds: 60 };
    const env = cloudEnv();
    const location = locationOf(env);
    const broker = stubCloudApi();
    expect((await runCliCapture(connectArgs, { env })).code).toBeNull();

    if (confirmation === 'GET') {
      writeCloudConnection(location, {
        ...readCloudConnection(location)!,
        accountBinding: undefined,
      });
    }
    broker.mockResolvedValueOnce(Response.json({ id: hostedDevice.id, state: 'settled', charge }));

    const writeFile = fs.writeFileSync;
    let proofWrites = 0;
    const write = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementation((destination, contents, options) => {
        if (typeof contents === 'string' && contents.includes('"brokerReleased":true')) {
          if (contents.includes('"phase":"closing"') || ++proofWrites === 1) {
            throw Object.assign(new Error('fixture record write failure'), { code: 'EIO' });
          }
        }
        writeFile(destination, contents, options);
      });
    const failed = await runCliCapture(['disconnect', '--json'], { env });
    write.mockRestore();
    expect(failed.code).toBe(1);
    expect(proofWrites).toBe(2);
    expect(readCloudConnection(location)).toMatchObject({
      id: hostedDevice.id,
      brokerReleased: true,
    });
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
    const blocked = await runCliCapture(['snapshot', '--json'], { env });
    expect(JSON.parse(blocked.stdout).error.details.reason).toBe('cloud_connection_changed');

    broker.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const retried = await runCliCapture(['disconnect', '--json'], { env });
    expect(retried.code, retried.stdout).toBeNull();
    expect(JSON.parse(retried.stdout).data.charge).toEqual(charge);
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', confirmation]);
    expect(readCloudConnection(location)).toBeNull();
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  },
);

test('disconnect preserves both errors when saving broker confirmation fails twice', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const firstError = new Error('First fixture write failure');
  const retryError = new Error('Retry fixture write failure');
  const failures = [firstError, retryError];
  const writeFile = fs.writeFileSync;
  vi.spyOn(fs, 'writeFileSync').mockImplementation((destination, contents, options) => {
    if (typeof contents === 'string' && contents.includes('"brokerReleased":true')) {
      throw failures.shift();
    }
    writeFile(destination, contents, options);
  });

  const result = await runCliCapture(['disconnect', '--json'], { env });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    cause: { message: firstError.message },
    details: { retryWriteError: retryError.message },
  });
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
});

test.each([
  { status: undefined, cause: new DOMException('Timed out waiting for DELETE', 'TimeoutError') },
  { status: 503, cause: new Error('Response body connection closed') },
])(
  'disconnect preserves the broker release failure cause and status ($status)',
  async ({ status, cause }) => {
    const env = cloudEnv();
    const broker = stubCloudApi();
    expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
    if (status === undefined) broker.mockRejectedValueOnce(cause);
    else {
      const body = new ReadableStream({ start: (stream) => stream.error(cause) });
      broker.mockResolvedValueOnce(new Response(body, { status }));
    }

    const result = await runCliCapture(['disconnect', '--json'], { env });
    expect(result.code).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error).toMatchObject({ code: 'COMMAND_FAILED', cause: { message: cause.message } });
    expect(error.details?.status).toBe(status);
  },
);

function startConnect(env: ReturnType<typeof cloudEnv>, client = createTestClient()) {
  const location = locationOf(env);
  vi.spyOn(plugins, 'ensureDeviceRouterPlugins').mockResolvedValue(undefined);
  return connectCommand({
    host: createTestHostEnvironment({ env: { ...env, AGENT_DEVICE_HOME: location.stateDir } }),
    flags: { ...location, platform: 'ios', json: true, help: false, version: false },
    positionals: ['cloud'],
    client,
    clientFor: () => client,
  });
}

async function pendingBooking(session = 'cloud-qa') {
  const env = { ...cloudEnv(), AGENT_DEVICE_SESSION: session };
  const location = locationOf(env);
  const started = Promise.withResolvers<RequestInit>();
  const late = Promise.withResolvers<Response>();
  const broker = stubCloudApi();
  broker.mockImplementationOnce(async (_url, init) => {
    started.resolve(init);
    return await late.promise;
  });
  const connecting = startConnect(env);
  const result = connecting.catch((error: unknown) => error);
  await Promise.race([started.promise, connecting]);
  const request = await started.promise;
  const key = postKey(request);
  expect(readCloudConnection(location)).toMatchObject({ generation: key, phase: 'pending' });
  return { env, location, broker, key, result, late, signal: request.signal };
}

test('bare disconnect cannot cancel a reservation replaced before dispatch without a candidate', async () => {
  const env = cloudEnv();
  const location = { stateDir: env.AGENT_DEVICE_STATE_DIR, session: 'default' };
  const origin = env.AGENT_DEVICE_CLOUD_BASE_URL;
  const broker = stubCloudApi();
  const pending = {
    session: location.session,
    origin,
    accountBinding: readCloudCaller(location.stateDir, env, origin)!.accountBinding,
    generation: 'first',
    fingerprint: 'request',
    phase: 'pending' as const,
  };
  writeCloudConnection(location, pending);
  const replacement = { ...pending, generation: 'second' };
  const finish = watchPendingConnect(location, replacement.generation, vi.fn());
  const select = sessions.selectCommandSession;
  vi.spyOn(sessions, 'selectCommandSession').mockImplementationOnce((options) => {
    const selected = select(options);
    writeCloudConnection(location, replacement);
    return selected;
  });
  try {
    const result = await runCliCapture(['disconnect', '--json'], {
      env: { ...env, AGENT_DEVICE_SESSION: undefined },
    });
    expect(JSON.parse(result.stdout).error.details.reason).toBe('cloud_connection_changed');
    expect(finish()).toBe(true);
    expect(readCloudConnection(location)).toEqual(replacement);
    expect(readRemoteConnectionState(location)).toBeNull();
    expect(broker).not.toHaveBeenCalled();
  } finally {
    finish();
  }
});

test('a disconnect that wins just before a create refusal reports cancellation at allocation', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  broker.mockImplementationOnce(async (_url, init) => {
    takePendingConnect(location, postKey(init)!);
    return Response.json({ error: 'invalid_request' }, { status: 400 });
  });
  const result = await runCliCapture(connectArgs, { env });
  expect(JSON.parse(result.stdout).error.details).toMatchObject({
    reason: 'connect_cancelled',
    stage: 'allocation',
    cleanup: 'unconfirmed',
  });
  expect(broker).toHaveBeenCalledOnce();
  broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
  const fresh = await runCliCapture(connectArgs, { env });
  expect(fresh.code, fresh.stdout).toBeNull();
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'POST']);
});

test.each([
  { phase: 'backoff', status: 429, lost: false, settled: true },
  { phase: 'backoff', status: 429, lost: true, settled: false },
  { phase: 'body', status: 429, lost: false, settled: true },
  { phase: 'body', status: 429, lost: true, settled: false },
  { phase: 'body', status: 400, lost: false, settled: true },
  { phase: 'body', status: 409, lost: false, settled: false },
  { phase: 'body', status: 201, lost: false, settled: false },
])(
  'disconnect during HTTP $status $phase accepts not_found only after definitive refusals (lost=$lost)',
  async ({ phase, status, lost, settled }) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const broker = stubCloudApi();
    const waiting = Promise.withResolvers<void>();
    const sleep = retry.sleep;
    vi.spyOn(retry, 'sleep').mockImplementation(async (ms, signal) => {
      if (ms === 2_000) return;
      if (ms === 60_000) waiting.resolve();
      await sleep(ms, signal);
    });
    if (lost) broker.mockRejectedValueOnce(new TypeError('Lost response'));
    let finishBody: (() => void) | undefined;
    const body =
      phase === 'body'
        ? new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                finishBody = () => controller.close();
                waiting.resolve();
              },
            },
            { highWaterMark: 0 },
          )
        : JSON.stringify({ error: 'rate_limited' });
    broker.mockResolvedValueOnce(
      new Response(body, {
        status,
        headers: { 'Retry-After': '60', 'Content-Type': 'application/json' },
      }),
    );
    broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
    const connecting = startConnect(env);
    const result = connecting.catch((error: unknown) => error);
    await Promise.race([waiting.promise, connecting]);
    const generation = readCloudConnection(location)!.generation;
    const disconnected = await runCliCapture(['disconnect', '--json'], { env });
    finishBody?.();
    expect(await result).toMatchObject({ details: { reason: 'connect_cancelled' } });
    expect(broker.mock.calls.at(-1)![0].searchParams.get('idempotencyKey')).toBe(generation);
    if (!settled) {
      expect(JSON.parse(disconnected.stdout).error.details.reason).toBe(
        'cloud_connection_allocation_unconfirmed',
      );
      expect(readCloudConnection(location)).toMatchObject({ generation, rollback: true });
      return;
    }
    expect(disconnected.code, disconnected.stdout).toBeNull();
    expect(readCloudConnection(location)).toBeNull();
    const fresh = await runCliCapture(connectArgs, { env });
    expect(fresh.code, fresh.stdout).toBeNull();
    expect(readCloudConnection(location)?.generation).not.toBe(generation);
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'POST']);
  },
);

test.each(['interrupt', 'disconnect', 'refusal'])(
  'a failed closing write keeps the original connect failure and pending record after %s',
  async (stop) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const broker = stubCloudApi();
    broker.mockImplementationOnce(async (_url, init) => {
      if (stop === 'interrupt') process.emit('SIGINT');
      if (stop === 'disconnect') takePendingConnect(location, postKey(init)!);
      return Response.json({ error: 'invalid_request', field: 'device' }, { status: 400 });
    });
    const writeFile = fs.writeFileSync;
    const write = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementation((destination, contents, options) => {
        if (typeof contents === 'string' && contents.includes('"phase":"closing"')) {
          throw Object.assign(new Error('Cannot save closing record'), { code: 'EIO' });
        }
        writeFile(destination, contents, options);
      });
    const failed = await runCliCapture(connectArgs, { env });
    write.mockRestore();
    expect(failed.code).toBe(stop === 'refusal' ? 1 : 130);
    const { error } = JSON.parse(failed.stdout);
    expect(error).toMatchObject({
      code: stop === 'refusal' ? 'INVALID_ARGS' : 'COMMAND_FAILED',
      hint: expect.stringContaining('disconnect'),
      details: {
        ...(stop === 'refusal'
          ? { reason: 'invalid_request', field: 'device', status: 400 }
          : { reason: 'connect_cancelled', stage: 'allocation' }),
        cleanup: 'unconfirmed',
        cleanupError: { code: 'EIO', message: 'Cannot save closing record' },
      },
    });
    expect(broker).toHaveBeenCalledOnce();
    expect(readCloudConnection(location)).toMatchObject({
      phase: 'pending',
      generation: postKey(broker.mock.calls[0]![1]),
    });
    const retried = await runCliCapture(['disconnect', '--json'], { env });
    expect(retried.code, retried.stdout).toBeNull();
    expect(readCloudConnection(location)).toBeNull();
  },
);

test('cancellation during forced teardown leaves no outstanding create before the first POST', async () => {
  const env = cloudEnv();
  const broker = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  broker.mockImplementationOnce(async () => {
    process.emit('SIGINT');
    return new Response(null, { status: 204 });
  });
  broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
  const stopped = await runCliCapture([...connectArgs, '--force'], { env });
  expect(JSON.parse(stopped.stdout).error.details).toMatchObject({
    reason: 'connect_cancelled',
    cleanup: 'released',
  });
  expect(readCloudConnection(locationOf(env))).toBeNull();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual([
    'POST',
    'DELETE',
    'GET',
    'POST',
  ]);
});

test('an absent first lookup cannot clear an interrupted create before the broker sees it', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  timeOutNextCreate(broker);
  broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
  const failed = await runCliCapture(connectArgs, { env });
  expect(JSON.parse(failed.stdout).error.details).toMatchObject({
    reason: 'connect_timeout',
    cleanup: 'unconfirmed',
  });
  vi.restoreAllMocks();
  const key = postKey(broker.mock.calls[0]![1]);
  expect(readCloudConnection(location)).toMatchObject({
    phase: 'closing',
    rollback: true,
    generation: key,
  });
  broker.mockResolvedValueOnce(Response.json({ id: hostedDevice.id, state: 'allocating' }));
  broker.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const retry = await runCliCapture(connectArgs, { env });
  expect(retry.code).toBe(1);
  expect(readCloudConnection(location)).toMatchObject({ generation: key, id: hostedDevice.id });
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual([
    'POST',
    'GET',
    'GET',
    'DELETE',
    'DELETE',
  ]);
});

test('disconnect cancels only the owning session and a late create cannot replace its retry', async () => {
  const { env, location, broker, key, result, late, signal } = await pendingBooking();
  const args = ['disconnect', '--json'];
  const other = await runCliCapture([...args, '--session', 'other'], { env });
  expect(other.code, other.stdout).toBeNull();
  const denied = await runCliCapture(args, {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'another-account' },
  });
  expect(JSON.parse(denied.stdout).error.details.reason).toBe(
    'cloud_connection_credential_mismatch',
  );
  const unauthenticated = await runCliCapture(args, {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
  });
  expect(JSON.parse(unauthenticated.stdout).error.code).toBe('UNAUTHORIZED');
  const duplicate = await runCliCapture(connectArgs, { env });
  expect(JSON.parse(duplicate.stdout).error.details.reason).toBe('cloud_connect_pending_conflict');
  expect(signal?.aborted).toBe(false);
  expect(broker).toHaveBeenCalledTimes(1);

  broker.mockResolvedValueOnce(Response.json({ id: hostedDevice.id, state: 'allocating' }));
  const ended = await runCliCapture(args, { env });
  expect(ended.code, ended.stdout).toBeNull();
  expect(JSON.parse(ended.stdout).data).toMatchObject({
    released: true,
    cloudSessionId: hostedDevice.id,
  });
  expect(signal?.aborted).toBe(true);
  expect(await result).toMatchObject({
    details: { reason: 'connect_cancelled', stage: 'allocation' },
  });
  expect(broker.mock.calls[1]![0].searchParams.get('idempotencyKey')).toBe(key);
  expect(readCloudConnection(location)).toBeNull();

  const replacement = { ...hostedDevice, id: '00000000-0000-4000-8000-000000000002' };
  broker.mockResolvedValueOnce(Response.json(replacement));
  const retry = await runCliCapture(connectArgs, { env });
  expect(retry.code, retry.stdout).toBeNull();
  const committed = readCloudConnection(location);
  expect(committed).toMatchObject({ phase: 'committed', id: replacement.id });
  expect(committed?.generation).not.toBe(key);
  late.resolve(Response.json(hostedDevice));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(readCloudConnection(location)).toEqual(committed);
  expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(replacement.id);
  expect(broker.mock.calls.map(([url, init]) => [init.method, url.pathname])).toEqual([
    ['POST', '/v1/sessions'],
    ['GET', '/v1/sessions'],
    ['DELETE', `/v1/sessions/${hostedDevice.id}`],
    ['POST', '/v1/sessions'],
  ]);
});

test('bare disconnect fences an unknown default allocation and retries its exact failed stop', async () => {
  const { env, location, broker, key, result, late } = await pendingBooking('default');
  const bare = { env: { ...env, AGENT_DEVICE_SESSION: undefined } };
  const disconnect = () => runCliCapture(['disconnect', '--json'], bare);
  const missing = () => Response.json({ error: 'not_found' }, { status: 404 });
  broker.mockResolvedValueOnce(missing());
  expect(JSON.parse((await disconnect()).stdout).error.details.reason).toBe(
    'cloud_connection_allocation_unconfirmed',
  );
  expect(await result).toMatchObject({
    details: { reason: 'connect_cancelled', cleanup: 'unconfirmed' },
  });
  expect(readCloudConnection(location)).toMatchObject({
    phase: 'closing',
    rollback: true,
    generation: key,
  });
  broker.mockResolvedValueOnce(missing());
  const blocked = await runCliCapture(connectArgs, bare);
  expect(JSON.parse(blocked.stdout).error.details).toMatchObject({
    reason: 'cloud_connection_allocation_unconfirmed',
    cleanup: 'unconfirmed',
  });
  broker.mockResolvedValueOnce(Response.json({ id: hostedDevice.id, state: 'allocating' }));
  broker.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const failed = await disconnect();
  expect(JSON.parse(failed.stdout).error.details.status).toBe(503);
  expect(readCloudConnection(location)).toMatchObject({
    phase: 'closing',
    rollback: true,
    id: hostedDevice.id,
    generation: key,
  });
  expect((await disconnect()).code).toBeNull();
  expect(readCloudConnection(location)).toBeNull();
  late.resolve(Response.json(hostedDevice));
  expect(
    broker.mock.calls.map(([url, init]) => [
      init.method,
      url.searchParams.get('idempotencyKey') ?? url.pathname,
    ]),
  ).toEqual([
    ['POST', '/v1/sessions'],
    ['GET', key],
    ['GET', key],
    ['GET', key],
    ['DELETE', `/v1/sessions/${hostedDevice.id}`],
    ['DELETE', `/v1/sessions/${hostedDevice.id}`],
  ]);
});

test('disconnect interrupts a pending proxy grant and retries only the unconfirmed lease', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi(proxyFrontDevice);
  const allocating = Promise.withResolvers<void>();
  const client = createTestClient({
    allocate: async ({ signal }) => {
      allocating.resolve();
      return await new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const connecting = startConnect(env, client);
  const result = connecting.catch((error: unknown) => error);
  await Promise.race([allocating.promise, connecting]);
  const proposed = readCloudConnection(location)?.hostedLeaseId;
  expect(proposed).toBeTruthy();
  const ended = await runCliCapture(['disconnect', '--json'], {
    env,
    defaultResponse: { ok: true, data: { released: false } },
  });
  expect(await result).toMatchObject({ details: { reason: 'connect_cancelled', stage: 'lease' } });
  expect(JSON.parse(ended.stdout).error.details.reason).toBe('cloud_connect_rollback_failed');
  expect(readCloudConnection(location)).toMatchObject({
    phase: 'closing',
    rollback: true,
    brokerReleased: true,
  });
  writeCloudConnection(location, {
    ...readCloudConnection(location)!,
    deadlineAt: new Date(0).toISOString(),
  });
  const retry = await runCliCapture(['disconnect', '--json'], {
    env,
    defaultResponse: { ok: true, data: { released: true } },
  });
  expect(retry.code, retry.stdout).toBeNull();
  for (const run of [ended, retry]) {
    expect(run.calls.map((call) => [call.command, call.meta?.leaseId])).toEqual([
      ['lease_release', proposed],
    ]);
  }
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
});

test('disconnect ends the booking before an outstanding readiness read returns', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  const probing = Promise.withResolvers<void>();
  const devices = Promise.withResolvers<never[]>();
  const client = createTestClient({
    listDevices: async () => {
      probing.resolve();
      return await devices.promise;
    },
  });
  const connecting = startConnect(env, client);
  const result = connecting.catch((error: unknown) => error);
  await Promise.race([probing.promise, connecting]);
  const ended = await runCliCapture(['disconnect', '--json'], { env });
  expect(ended.code, ended.stdout).toBeNull();
  expect(await result).toMatchObject({ details: { reason: 'connect_cancelled', stage: 'probe' } });
  devices.resolve([]);
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
  expect(readRemoteConnectionState(location)).toBeNull();
});

test('a disconnect queued for one pending generation cannot end a replacement', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const broker = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const original = readCloudConnection(location)!;
  const state = readRemoteConnectionState(location)!;
  const replacement = {
    ...original,
    generation: 'replacement',
    id: '00000000-0000-4000-8000-000000000002',
  };
  const contended = Promise.withResolvers<void>();
  const acquire = hostFiles.acquireProcessLock;
  vi.spyOn(hostFiles, 'acquireProcessLock').mockImplementation((options) =>
    acquire({
      ...options,
      onContention: () => {
        options.onContention?.();
        contended.resolve();
      },
    }),
  );
  const { result } = await withConnectionLock(location.stateDir, location.session, async () => {
    writeCloudConnection(location, { ...original, phase: 'pending' });
    const result = runCliCapture(['disconnect', '--json'], { env });
    await Promise.race([contended.promise, result]);
    writeRemoteConnectionState({
      stateDir: location.stateDir,
      state: {
        ...state,
        cloudSession: {
          ...state.cloudSession!,
          id: replacement.id,
          generation: replacement.generation,
        },
      },
    });
    writeCloudConnection(location, replacement);
    return { result };
  });
  expect(JSON.parse((await result).stdout).error.details.reason).toBe('cloud_connection_changed');
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
  expect(readCloudConnection(location)).toEqual(replacement);
});
