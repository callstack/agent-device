import { afterEach, expect, test, vi } from 'vitest';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import { hostedReadinessReply, runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  proxyFrontDevice,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A hosted broker that acknowledges readiness and records every receipt. */
function stubReadinessBroker(options: { ack?: boolean; receipt?: number } = {}) {
  const session = { ...hostedDevice };
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      return new Response(null, { status: options.receipt ?? 204 });
    }
    if (init.method === 'POST') {
      return Response.json(session, {
        status: 201,
        headers: options.ack === false ? {} : { 'Readiness-Protocol': '1' },
      });
    }
    if (init.method === 'GET') return Response.json({ id: session.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const calls = () =>
    fetchMock.mock.calls.map(([url, init]) => ({
      method: String(init.method),
      path: url.pathname,
      key: new Headers(init.headers).get('Idempotency-Key'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    }));
  return {
    fetchMock,
    calls,
    receipts: () => calls().filter((call) => call.path.endsWith('/readiness')),
  };
}

test('connect succeeds only after the device answers, and reports one receipt', async () => {
  const env = cloudEnv();
  const broker = stubReadinessBroker();
  const result = await runCliCapture(connectArgs, { env });
  expect(result.code, result.stdout).toBeNull();
  const probe = result.calls.map(({ command, session }) => [command, session]);
  expect(probe).toEqual([
    ['devices', 'cloud-qa-readiness'],
    ['settings', 'cloud-qa-readiness'],
  ]);
  expect(result.calls[1]?.flags).toMatchObject({ udid: 'HOSTED-SIM-1' });
  const data = JSON.parse(result.stdout).data;
  expect(data).toMatchObject({ cloudSessionId: hostedDevice.id, ready: true });
  expect(data.readyElapsedMs).toEqual(expect.any(Number));
  const [receipt] = broker.receipts();
  expect(broker.receipts()).toHaveLength(1);
  const record = readCloudConnection(locationOf(env));
  expect(receipt).toMatchObject({
    path: `/v1/sessions/${hostedDevice.id}/readiness`,
    key: record?.generation,
    body: { elapsedMs: data.readyElapsedMs },
  });
  expect(record).toMatchObject({ phase: 'committed', readiness: 1 });
  expect(record?.receipt).toBeUndefined();
  expect(result.stderr).toMatch(/connect cloud: checking device/);
});

test('a broker without the readiness acknowledgement still gets a probed device and no receipt', async () => {
  const env = cloudEnv();
  const broker = stubReadinessBroker({ ack: false });
  const result = await runCliCapture(connectArgs, { env });
  expect(result.code, result.stdout).toBeNull();
  expect(result.calls.map(({ command }) => command)).toEqual(['devices', 'settings']);
  expect(broker.receipts()).toEqual([]);
  expect(readCloudConnection(locationOf(env))?.readiness).toBeUndefined();
});

test('an invalid readiness reply fails connect with its reason and ends the session', async () => {
  const env = cloudEnv();
  const broker = stubReadinessBroker();
  const result = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings'
        ? { ok: true, data: { setting: 'text-size' } }
        : hostedReadinessReply(req)!,
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error.details).toMatchObject({
    reason: 'probe_invalid_reply',
    stage: 'probe',
  });
  expect(broker.calls().map(({ method }) => method)).toEqual(['POST', 'DELETE']);
  expect(broker.receipts()).toEqual([]);
  expect(readCloudConnection(locationOf(env))).toBeNull();
  expect(readRemoteConnectionState(locationOf(env))).toBeNull();
});

test('a receipt the broker could not take is retried on disconnect before the session ends', async () => {
  const env = cloudEnv();
  const broker = stubReadinessBroker({ receipt: 503 });
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const saved = readCloudConnection(locationOf(env))?.receipt;
  expect(saved).toEqual({ elapsedMs: expect.any(Number) });

  broker.fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  const tail = broker.calls().slice(-2);
  expect(tail.map(({ method, path }) => [method, path])).toEqual([
    ['POST', `/v1/sessions/${hostedDevice.id}/readiness`],
    ['DELETE', `/v1/sessions/${hostedDevice.id}`],
  ]);
  expect(tail[0]?.body).toEqual(saved);
});

test('an identical connect revalidates the committed device and sends no second receipt', async () => {
  const env = cloudEnv();
  const broker = stubReadinessBroker();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const first = readCloudConnection(locationOf(env));

  const again = await runCliCapture(connectArgs, { env });
  expect(again.code, again.stdout).toBeNull();
  expect(again.calls.map(({ command }) => command)).toEqual(['devices', 'settings']);
  expect(JSON.parse(again.stdout).data).toMatchObject({
    cloudSessionId: hostedDevice.id,
    ready: true,
  });
  expect(broker.calls().filter(({ method }) => method === 'POST')).toHaveLength(2);
  expect(broker.receipts()).toHaveLength(1);
  expect(readCloudConnection(locationOf(env))).toEqual(first);
});

test('a proxy front leases its device inside connect, and the first command reuses that lease', async () => {
  const env = cloudEnv();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: URL, init: RequestInit) =>
      init.method === 'POST'
        ? Response.json(proxyFrontDevice, { status: 201 })
        : new Response(null, { status: 204 }),
    ),
  );
  const front = withLeaseAllocation();
  const connected = await runCliCapture([...connectArgs, '--vendor', 'provider-a'], {
    env,
    sendToDaemon: front,
  });
  expect(connected.code, connected.stdout).toBeNull();
  const commands = connected.calls.map(({ command }) => command);
  expect(commands).toEqual(['lease_allocate', 'settings']);
  const leaseId = connected.calls[0]?.meta?.leaseId;
  expect(connected.calls[1]?.meta).toMatchObject({ leaseId });
  expect(connected.calls[1]?.session).toBe('cloud-qa');
  expect(JSON.parse(connected.stdout).data).toMatchObject({ leaseId, ready: true });

  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
    env,
    sendToDaemon: front,
  });
  expect(opened.code, opened.stdout).toBeNull();
  expect(opened.calls.filter(({ command }) => command === 'lease_allocate')).toEqual([]);
  expect(opened.calls.at(-1)).toMatchObject({ command: 'open', meta: { leaseId } });
  expect(
    (await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front })).code,
  ).toBeNull();
});

test('a lease the proxy front refuses fails connect at the lease stage and ends the session', async () => {
  const env = cloudEnv();
  const fetchMock = vi.fn(async (_url: URL, init: RequestInit) =>
    init.method === 'POST'
      ? Response.json(proxyFrontDevice, { status: 201 })
      : new Response(null, { status: 204 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req: CapturedDaemonRequest) =>
      req.command === 'lease_allocate'
        ? { ok: false, error: { code: 'UNAUTHORIZED', message: 'Front refused the lease.' } }
        : { ok: true, data: {} },
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error.code).toBe('UNAUTHORIZED');
  expect(result.calls.map(({ command }) => command)).toEqual(['lease_allocate']);
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(locationOf(env))).toBeNull();
});
