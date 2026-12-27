import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { forgetUncommittedGeneration } from '../cli/connection/cloud-connect.ts';
import fs from 'node:fs';
import {
  cloudAttachmentPath,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedReadinessReply, runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  proxyFrontDevice,
  withLeaseAllocation,
  withoutAccountReadiness,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A hosted broker with one session per key that records every call and readiness receipt. */
function stubBroker(
  options: {
    session?: typeof hostedDevice;
    lookupId?: string;
    receipt?: () => Response | Promise<Response>;
  } = {},
) {
  const session = options.session ?? hostedDevice;
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      return options.receipt?.() ?? new Response(null, { status: 204 });
    }
    if (init.method === 'POST') return Response.json(session, { status: 201 });
    if (init.method === 'GET') {
      return Response.json({ id: options.lookupId ?? session.id, state: 'running' });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', withoutAccountReadiness(fetchMock));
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
    methods: () => calls().map(({ method, path }) => `${method} ${path}`),
    receipts: () => calls().filter((call) => call.path.endsWith('/readiness')),
  };
}

const sessionPath = `/v1/sessions/${hostedDevice.id}`;

function apiKeyBinding(key: string): string {
  return `api-key:${createHash('sha256').update(key).digest('hex')}`;
}

test('connect succeeds only after the device answers, commits its device, and reports one receipt', async () => {
  const env = cloudEnv();
  const broker = stubBroker();
  const result = await runCliCapture(connectArgs, { env });
  expect(result.code, result.stdout).toBeNull();
  expect(result.calls.map(({ command, session }) => [command, session])).toEqual([
    ['devices', 'cloud-qa'],
    ['settings', 'cloud-qa'],
  ]);
  expect(result.calls[1]?.flags).toMatchObject({ udid: 'HOSTED-SIM-1' });
  const data = JSON.parse(result.stdout).data;
  expect(data).toMatchObject({ cloudSessionId: hostedDevice.id, ready: true });
  const record = readCloudConnection(locationOf(env));
  expect(broker.receipts()).toEqual([
    {
      method: 'POST',
      path: `${sessionPath}/readiness`,
      key: record?.generation,
      // Without a lease, the receipt names the device the hosted daemon listed.
      body: {
        elapsedMs: data.readyElapsedMs,
        device: { model: 'Hosted device' },
        timings: expect.arrayContaining([expect.objectContaining({ stage: 'commit' })]),
      },
    },
  ]);
  expect(data.grantedDevice).toEqual({ model: 'Hosted device' });
  expect(record).toMatchObject({
    phase: 'committed',
    target: { platform: 'ios', id: 'HOSTED-SIM-1' },
  });
  expect(record?.receipt).toBeUndefined();
  expect(result.stderr).toMatch(/connect cloud: checking device/);
});

test('the first command after connect selects the device that answered', async () => {
  const env = cloudEnv();
  stubBroker();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const snapshot = await runCliCapture(['snapshot', '--json'], { env });
  expect(snapshot.calls.at(-1)).toMatchObject({
    command: 'snapshot',
    flags: expect.objectContaining({ udid: 'HOSTED-SIM-1' }),
  });
});

test('an unreachable receipt endpoint never fails connect, and the committed receipt is retried', async () => {
  const env = cloudEnv();
  let receiptStatus = 503;
  const broker = stubBroker({ receipt: () => new Response(null, { status: receiptStatus }) });
  const connected = await runCliCapture(connectArgs, { env });
  expect(connected.code, connected.stdout).toBeNull();
  const saved = readCloudConnection(locationOf(env))?.receipt;
  expect(saved).toEqual({
    elapsedMs: expect.any(Number),
    device: { model: 'Hosted device' },
    timings: expect.arrayContaining([expect.objectContaining({ stage: 'create' })]),
  });

  receiptStatus = 204;
  const command = await runCliCapture(['devices', '--json'], { env });
  expect(command.code, command.stdout).toBeNull();
  await vi.waitFor(() => expect(readCloudConnection(locationOf(env))?.receipt).toBeUndefined());
  // The retry sends the observation captured at commit, timings included, unchanged.
  expect(broker.receipts().map(({ body }) => body)).toEqual([saved, saved]);
});

test('the receipt switch suppresses saved readiness retries during use and disconnect', async () => {
  const env = cloudEnv();
  const broker = stubBroker({ receipt: () => new Response(null, { status: 503 }) });
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  expect(readCloudConnection(locationOf(env))?.receipt).toBeDefined();
  const disabled = { ...env, AGENT_DEVICE_NO_CLOUD_RECEIPTS: '1' };
  for (const command of ['devices', 'disconnect']) {
    const result = await runCliCapture([command, '--json'], { env: disabled });
    expect(result.code, result.stdout).toBeNull();
  }
  expect(broker.receipts()).toHaveLength(1);
});

test('a receipt response held open delays neither connect nor disconnect', async () => {
  const env = cloudEnv();
  const broker = stubBroker({ receipt: () => new Promise<never>(() => {}) as never });
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(broker.methods()).toContain(`DELETE ${sessionPath}`);
});

test('disconnect sends a committed receipt once before it ends the session, and a 503 never blocks it', async () => {
  const env = cloudEnv();
  const broker = stubBroker({ receipt: () => new Response(null, { status: 503 }) });
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const disconnected = await runCliCapture(['disconnect', '--json'], { env });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(broker.methods().slice(-2)).toEqual([
    `POST ${sessionPath}/readiness`,
    `DELETE ${sessionPath}`,
  ]);
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

test('an invalid readiness reply fails connect, ends the session, and reports the cleanup', async () => {
  const env = cloudEnv();
  const broker = stubBroker();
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
    cleanup: 'released',
  });
  expect(broker.methods()).toEqual(['POST /v1/sessions', `DELETE ${sessionPath}`]);
  expect(readCloudConnection(locationOf(env))).toBeNull();
  expect(readRemoteConnectionState(locationOf(env))).toBeNull();
});

test('a proof that arrives after the deadline is not published', async () => {
  const env = cloudEnv();
  const broker = stubBroker();
  const result = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'settings') {
        vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 300_001);
      }
      return hostedReadinessReply(req)!;
    },
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error.details).toMatchObject({
    reason: 'connect_timeout',
    cleanup: 'released',
  });
  expect(broker.receipts()).toEqual([]);
  expect(broker.methods()).toContain(`DELETE ${sessionPath}`);
  expect(readRemoteConnectionState(locationOf(env))).toBeNull();
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

test('an identical connect checks the committed device again and sends no second receipt', async () => {
  const env = cloudEnv();
  const broker = stubBroker();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const first = readCloudConnection(locationOf(env));

  const again = await runCliCapture(connectArgs, { env });
  expect(again.code, again.stdout).toBeNull();
  expect(again.calls.map(({ command }) => command)).toEqual(['devices', 'settings']);
  expect(JSON.parse(again.stdout).data).toMatchObject({
    cloudSessionId: hostedDevice.id,
    ready: true,
  });
  expect(broker.methods().filter((call) => call === 'POST /v1/sessions')).toHaveLength(1);
  expect(broker.receipts()).toHaveLength(1);
  expect(readCloudConnection(locationOf(env))).toEqual(first);
});

test('an identical connect that finds another device fails without touching the session', async () => {
  const env = cloudEnv();
  const broker = stubBroker();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const result = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'devices'
        ? {
            ok: true,
            data: {
              devices: [
                {
                  platform: 'ios',
                  target: 'mobile',
                  kind: 'simulator',
                  id: 'OTHER',
                  name: 'x',
                  booted: true,
                },
              ],
            },
          }
        : hostedReadinessReply(req)!,
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error.details.reason).toBe('target_mismatch');
  expect(broker.methods().filter((call) => call.startsWith('DELETE'))).toEqual([]);
  expect(readCloudConnection(locationOf(env))?.phase).toBe('committed');
});

test('a connect a crash left uncommitted is ended by the next connect, which starts fresh', async () => {
  const env = cloudEnv();
  const leftover = '00000000-0000-4000-8000-0000000000aa';
  writeCloudConnection(locationOf(env), {
    session: 'cloud-qa',
    generation: 'crashed-generation',
    phase: 'pending',
    origin: 'https://cloud.example',
    fingerprint: 'f',
    accountBinding: apiKeyBinding(env.AGENT_DEVICE_CLOUD_API_KEY),
    id: leftover,
  });
  const broker = stubBroker();
  const retried = await runCliCapture(connectArgs, { env });
  expect(retried.code, retried.stdout).toBeNull();
  expect(broker.methods().slice(0, 2)).toEqual([
    `DELETE /v1/sessions/${leftover}`,
    'POST /v1/sessions',
  ]);
  expect(readCloudConnection(locationOf(env))).toMatchObject({
    phase: 'committed',
    id: hostedDevice.id,
  });
});

test('a connect a crash left under another account is never looked up or replaced', async () => {
  const env = cloudEnv();
  const leftover = {
    session: 'cloud-qa',
    generation: 'crashed-generation',
    phase: 'pending' as const,
    origin: 'https://cloud.example',
    fingerprint: 'f',
    accountBinding: apiKeyBinding('another-account-key'),
  };
  writeCloudConnection(locationOf(env), leftover);
  const broker = stubBroker();

  const refused = await runCliCapture(connectArgs, { env });

  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    details: { reason: 'cloud_connection_credential_mismatch' },
    hint: expect.stringMatching(/API key or the CLI login that booked it.*disconnect --forget/),
  });
  expect(broker.methods()).toEqual([]);
  expect(readCloudConnection(locationOf(env))).toEqual(leftover);
});

test('a connect after a confirmed release proof without an account binding needs forget first', async () => {
  const env = cloudEnv();
  const leftover = {
    session: 'cloud-qa',
    generation: 'crashed-generation',
    origin: 'https://cloud.example',
    id: '00000000-0000-4000-8000-0000000000aa',
    phase: 'closing' as const,
    brokerReleased: true as const,
  };
  writeCloudConnection(locationOf(env), leftover);
  const broker = stubBroker();

  // After the cloud end nothing shows who owns the lease, so no credential may release it.
  const refused = await runCliCapture(connectArgs, { env });
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    details: { reason: 'cloud_connection_credential_mismatch' },
    hint: expect.stringMatching(/disconnect --forget/),
  });
  expect(broker.methods()).toEqual([]);
  expect(readCloudConnection(locationOf(env))).toEqual(leftover);

  const forgotten = await runCliCapture(['disconnect', '--forget', '--session', 'cloud-qa'], {
    env,
  });
  expect(forgotten.code, forgotten.stdout).toBeNull();
  const connected = await runCliCapture(connectArgs, { env });
  expect(connected.code, connected.stdout).toBeNull();
  expect(broker.methods()[0]).toBe('POST /v1/sessions');
});

test.each([
  {
    shape: 'an unbound pending record',
    record: { phase: 'pending' as const, fingerprint: 'f' },
    calls: [
      'GET /v1/sessions',
      'DELETE /v1/sessions/00000000-0000-4000-8000-0000000000aa',
      'POST /v1/sessions',
    ],
  },
])('a connect after $shape without an account binding proceeds', async ({ record, calls }) => {
  const env = cloudEnv();
  writeCloudConnection(locationOf(env), {
    session: 'cloud-qa',
    generation: 'crashed-generation',
    origin: 'https://cloud.example',
    id: '00000000-0000-4000-8000-0000000000aa',
    ...record,
  });
  const broker = stubBroker({ lookupId: '00000000-0000-4000-8000-0000000000aa' });

  const connected = await runCliCapture(connectArgs, { env });

  expect(connected.code, connected.stdout).toBeNull();
  expect(broker.methods().slice(0, calls.length)).toEqual(calls);
  expect(readCloudConnection(locationOf(env))).toMatchObject({
    phase: 'committed',
    id: hostedDevice.id,
  });
});

test('a direct connection refuses connect cloud before any allocation, even with --force', async () => {
  const env = cloudEnv();
  const broker = stubBroker();
  const direct = await runCliCapture(
    [
      'connect',
      'proxy',
      '--daemon-base-url',
      'https://proxy.example/agent-device',
      '--daemon-auth-token',
      'proxy-token',
      '--json',
    ],
    { env },
  );
  expect(direct.code, direct.stdout).toBeNull();
  for (const args of [connectArgs, [...connectArgs, '--force']]) {
    const refused = await runCliCapture(args, { env });
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.details.reason).toBe('connection_kind_conflict');
  }
  expect(broker.calls()).toEqual([]);
  expect(readRemoteConnectionState(locationOf(env))?.cloudSession).toBeUndefined();
});

test('a hosted connection refuses a direct connect, even with --force', async () => {
  const env = cloudEnv();
  stubBroker();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const refused = await runCliCapture(
    [
      'connect',
      'proxy',
      '--daemon-base-url',
      'https://proxy.example/agent-device',
      '--daemon-auth-token',
      'proxy-token',
      '--force',
      '--json',
    ],
    { env },
  );
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('connection_kind_conflict');
  expect(readCloudConnection(locationOf(env))?.phase).toBe('committed');
});

test('a forced hosted replacement whose device fails ends both allocations and keeps nothing published', async () => {
  const env = cloudEnv();
  const second = { ...hostedDevice, id: '00000000-0000-4000-8000-000000000002' };
  let creates = 0;
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST' && !url.pathname.endsWith('/readiness')) {
      creates += 1;
      return Response.json(creates === 1 ? hostedDevice : second, { status: 201 });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', withoutAccountReadiness(fetchMock));
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const replaced = await runCliCapture([...connectArgs, '--force'], {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings' || req.command === 'snapshot'
        ? { ok: false, error: { code: 'UNSUPPORTED_OPERATION', message: 'no' } }
        : hostedReadinessReply(req)!,
  });
  expect(replaced.code).toBe(1);
  expect(JSON.parse(replaced.stdout).error.details).toMatchObject({
    reason: 'probe_unsupported',
    cleanup: 'released',
  });
  const deletes = fetchMock.mock.calls
    .filter(([, init]) => init.method === 'DELETE')
    .map(([url]) => url.pathname);
  expect(deletes).toEqual([sessionPath, `/v1/sessions/${second.id}`]);
  expect(readCloudConnection(locationOf(env))).toBeNull();
  expect(readRemoteConnectionState(locationOf(env))).toBeNull();
});

test('a receipt saved without a device, as an older client writes it, is still delivered', async () => {
  const env = cloudEnv();
  let receiptStatus = 503;
  const broker = stubBroker({ receipt: () => new Response(null, { status: receiptStatus }) });
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const location = locationOf(env);
  const record = readCloudConnection(location)!;
  writeCloudConnection(location, { ...record, receipt: { elapsedMs: 1200 } });

  receiptStatus = 204;
  expect((await runCliCapture(['devices', '--json'], { env })).code).toBeNull();
  await vi.waitFor(() => expect(readCloudConnection(location)?.receipt).toBeUndefined());
  expect(broker.receipts().at(-1)?.body).toEqual({ elapsedMs: 1200 });
});

test('a cloud API that rejects the receipt never fails connect and drops the receipt', async () => {
  const env = cloudEnv();
  const broker = stubBroker({ receipt: () => new Response(null, { status: 422 }) });
  const connected = await runCliCapture(connectArgs, { env });
  expect(connected.code, connected.stdout).toBeNull();
  expect(broker.receipts()).toHaveLength(1);
  expect(readCloudConnection(locationOf(env))?.receipt).toBeUndefined();
});

test('a proxy front lease reports the device it granted in the receipt and the connect output', async () => {
  const env = cloudEnv();
  const fetchMock = proxyFrontBroker();
  const front = withLeaseAllocation();
  const connected = await runCliCapture([...connectArgs, '--vendor', 'provider-a'], {
    env,
    sendToDaemon: front,
  });
  expect(connected.code, connected.stdout).toBeNull();
  const granted = { model: 'iPhone 16', osVersion: '26.2' };
  expect(JSON.parse(connected.stdout).data.grantedDevice).toEqual(granted);
  const receipts = fetchMock.mock.calls
    .filter(([url]) => url.pathname.endsWith('/readiness'))
    .map(([, init]) => JSON.parse(String(init.body)));
  expect(receipts).toEqual([
    { elapsedMs: expect.any(Number), device: granted, timings: expect.any(Array) },
  ]);

  const human = await runCliCapture(
    ['connect', 'cloud', '--platform', 'ios', '--vendor', 'provider-a'],
    {
      env,
      sendToDaemon: front,
    },
  );
  expect(human.code, human.stdout).toBeNull();
  expect(human.stdout).toContain('Device: iPhone 16, 26.2');
  expect(
    (await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front })).code,
  ).toBeNull();
});

function proxyFrontBroker() {
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST' && !url.pathname.endsWith('/readiness')) {
      return Response.json(proxyFrontDevice, { status: 201 });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', withoutAccountReadiness(fetchMock));
  return fetchMock;
}

test('a proxy front leases inside connect, probes the leased device, and the first command reuses that lease', async () => {
  const env = cloudEnv();
  proxyFrontBroker();
  const front = withLeaseAllocation();
  const args = [
    ...connectArgs,
    '--vendor',
    'provider-a',
    '--device',
    'iPhone 17 Pro',
    '--os',
    '26',
  ];
  const connected = await runCliCapture(args, { env, sendToDaemon: front });
  expect(connected.code, connected.stdout).toBeNull();
  expect(connected.calls.map(({ command }) => command)).toEqual(['lease_allocate', 'settings']);
  // The front grants the requested model, not its default one.
  expect(connected.calls[0]?.flags?.device).toBe('iPhone 17 Pro');
  expect(connected.calls[0]?.flags?.osVersion).toBe('26');
  const leaseId = connected.calls[0]?.meta?.leaseId;
  expect(connected.calls[1]).toMatchObject({
    session: 'cloud-qa',
    meta: expect.objectContaining({ leaseId }),
    flags: expect.objectContaining({ udid: expect.any(String) }),
  });
  expect(readCloudConnection(locationOf(env))?.hostedLeaseId).toBe(leaseId);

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
  const fetchMock = proxyFrontBroker();
  const result = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req: CapturedDaemonRequest) =>
      req.command === 'lease_allocate'
        ? { ok: false, error: { code: 'UNAUTHORIZED', message: 'Front refused the lease.' } }
        : { ok: true, data: { released: false, absent: true } },
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: 'UNAUTHORIZED',
    details: { stage: 'lease', cleanup: 'released' },
  });
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

test('Ctrl-C during an allocation in flight exits 130, settles the lease and session independently, and the next connect books nothing until the release is confirmed', async () => {
  const env = cloudEnv();
  const fetchMock = proxyFrontBroker();
  const front = withLeaseAllocation();
  const releases: unknown[] = [];
  const result = await runCliCapture(connectArgs, {
    env,
    sendToDaemon: async (req, options) => {
      if (req.command === 'lease_allocate') {
        // The front grants the lease while the client cancels, so the client never sees the grant.
        process.emit('SIGINT');
        await front(req);
        await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve));
        throw new DOMException('aborted', 'AbortError');
      }
      if (req.command === 'lease_release') releases.push(req.meta?.leaseId);
      return await front(req);
    },
  });
  expect(result.code).toBe(130);
  expect(JSON.parse(result.stdout).error.details).toMatchObject({
    reason: 'connect_cancelled',
    stage: 'lease',
  });
  const proposed = result.calls.find(({ command }) => command === 'lease_allocate')?.meta?.leaseId;
  expect(releases).toEqual([proposed]);
  // This front scopes a release by the device key of a grant the client never saw, so the release
  // is unconfirmed: the key, the lease scope and the attachment stay for disconnect.
  // The broker session ends regardless of the lease outcome.
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    details: expect.objectContaining({ cleanup: 'unconfirmed' }),
    hint: expect.stringMatching(/agent-device disconnect/),
  });
  expect(readCloudConnection(locationOf(env))).toMatchObject({
    phase: 'closing',
    hostedLeaseId: proposed,
    brokerReleased: true,
  });
  expect(fs.existsSync(cloudAttachmentPath(locationOf(env)))).toBe(true);

  // The next connect retries the release. While it stays unconfirmed, the closing record keeps the
  // booking id and recovery key, and no second booking starts.
  const retried = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(retried.code).toBe(1);
  expect(JSON.parse(retried.stdout).error.details).toMatchObject({
    reason: 'cloud_connect_rollback_failed',
    cleanup: 'unconfirmed',
  });
  // The cloud confirmed the first DELETE and the record saved that, so the retry never asks the
  // cloud about that booking again; only the local lease release is still unconfirmed.
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(locationOf(env))).toMatchObject({
    phase: 'closing',
    hostedLeaseId: proposed,
    brokerReleased: true,
  });
});

test('forgetting an uncommitted generation never removes a newer generation', () => {
  const env = cloudEnv();
  const newer = {
    session: 'cloud-qa',
    generation: 'newer',
    phase: 'pending' as const,
    origin: 'https://cloud.example',
    fingerprint: 'f',
  };
  writeCloudConnection(locationOf(env), newer);
  forgetUncommittedGeneration(locationOf(env), { ...newer, generation: 'older', phase: 'closing' });
  expect(readCloudConnection(locationOf(env))?.generation).toBe('newer');
});
