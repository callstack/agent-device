import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { writeCliSession } from '../cli/auth-session.ts';
import {
  cloudAttachmentPath,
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
  locationOf,
  postKey,
  proxyFrontDevice,
  stubCloudApi,
  timeOutAllocation,
  timeOutNextCreate,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a binding mismatch keeps a known session ID and sends no broker DELETE', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const fetchMock = stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();

  const other = { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'other-account-api-key' };
  const refused = await runCliCapture(['disconnect', '--json'], { env: other });
  expect(JSON.parse(refused.stdout).error.details.reason).toBe(
    'cloud_connection_credential_mismatch',
  );
  expect(readCloudConnection(location)?.id).toBe(hostedDevice.id);
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);

  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
  expect(readCloudConnection(location)).toBeNull();
});

function writeLegacyPending(env: ReturnType<typeof cloudEnv>, id?: string) {
  const location = locationOf(env);
  const record = prepareCloudConnection(
    location.session,
    readCloudSessionRequest({ platform: 'ios', json: false, help: false, version: false }),
    env.AGENT_DEVICE_CLOUD_BASE_URL,
    null,
  );
  writeCloudConnection(location, { ...record, id });
  return record;
}

test.each([
  { kind: 'malformed', reason: 'cloud_connection_record_malformed' },
  { kind: 'unreadable', reason: 'cloud_connection_record_unreadable' },
])(
  'forget clears the $kind record it cannot read only without a credential',
  async ({ kind, reason }) => {
    const env = cloudEnv();
    const location = locationOf(env);
    writeLegacyPending(env);
    const file = path.join(cloudConnectionDir(location), 'record.json');
    if (kind === 'malformed') fs.writeFileSync(file, '{');
    const openSync = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (kind === 'unreadable' && args[0] === file) {
        throw Object.assign(new Error('fixture cannot open the record'), { code: 'EACCES' });
      }
      return openSync(...args);
    });
    const fetchMock = stubCloudApi();

    const refused = await runCliCapture(['disconnect', '--json'], { env });
    expect(JSON.parse(refused.stdout).error).toMatchObject({
      details: { reason },
      hint: expect.stringMatching(/disconnect --forget.*unset AGENT_DEVICE_CLOUD_API_KEY/),
    });
    // Neither a record nor a saved connection names an identity, so a credential is refused.
    const forgetArgs = ['disconnect', '--forget', '--session', location.session, '--json'];
    const credentialed = await runCliCapture(forgetArgs, { env });
    expect(JSON.parse(credentialed.stdout).error.details.reason).toBe(
      'cloud_connection_credential_mismatch',
    );
    expect(fs.existsSync(file)).toBe(true);
    const forgotten = await runCliCapture(forgetArgs, {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
    });
    expect(forgotten.code, forgotten.stdout).toBeNull();
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true, released: false });
    expect(fs.existsSync(file)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test.skipIf(process.platform === 'win32')('forget refuses an unsafe record file', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  writeLegacyPending(env);
  const file = path.join(cloudConnectionDir(location), 'record.json');
  fs.chmodSync(file, 0o644);
  const fetchMock = stubCloudApi();
  const refused = await runCliCapture(
    ['disconnect', '--forget', '--session', location.session, '--json'],
    { env },
  );
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_credential_store_unsafe');
  expect(fs.existsSync(file)).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([undefined, hostedDevice.id])(
  'an unbound legacy allocation with ID %s needs proof or an explicit local forget',
  async (id) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const record = writeLegacyPending(env, id);
    const fetchMock = stubCloudApi();
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
    const blocked = await runCliCapture(['disconnect', '--json'], { env });
    expect(JSON.parse(blocked.stdout).error).toMatchObject({
      details: { reason: 'cloud_connection_allocation_unconfirmed' },
      hint: expect.stringContaining('disconnect --forget'),
    });
    expect(readCloudConnection(location)).toMatchObject({ generation: record.generation });
    expect(readCloudConnection(location)?.accountBinding).toBeUndefined();
    expect(readCloudConnection(location)?.id).toBe(id);

    // An unbound record verifies no credential, so forget clears it for the owner's key too.
    const forgotten = await runCliCapture(
      ['disconnect', '--forget', '--session', location.session, '--json'],
      { env },
    );
    expect(JSON.parse(forgotten.stdout).data).toMatchObject({ forgotten: true, released: false });
    expect(forgotten.stderr).toContain(
      'A rental may still exist on the hosted broker until its deadline.',
    );
    expect(readCloudConnection(location)).toBeNull();
    expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
  },
);

test.each([
  { accountId: 'original-account', label: 'bound', legacy: false },
  { accountId: undefined, label: 'session-bound', legacy: false },
  { accountId: 'original-account', label: 'legacy raw account', legacy: true },
])(
  'disconnect verifies a $label login across access token rotation',
  async ({ accountId, legacy }) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const loginEnv = { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined };
    writeCliSession({
      stateDir: location.stateDir,
      session: {
        version: 2,
        id: 'fixture-login',
        accountId,
        cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
        refreshCredential: 'login-refresh-credential',
        createdAt: new Date().toISOString(),
      },
    });
    const fetchMock = stubCloudApi();
    fetchMock.mockResolvedValueOnce(Response.json({ accessToken: 'first-access-token' }));
    await timeOutAllocation(loginEnv, fetchMock);
    const pending = readCloudConnection(location);
    expect(pending?.generation).toBe(postKey(fetchMock.mock.calls[1]![1]));
    const digest = createHash('sha256')
      .update(accountId ?? 'fixture-login')
      .digest('hex');
    expect(pending?.accountBinding).toBe(`${accountId ? 'account' : 'login'}-sha256:${digest}`);
    expect(JSON.stringify(pending)).not.toContain('first-access-token');
    if (legacy)
      writeCloudConnection(location, { ...pending!, accountBinding: `account:${accountId}` });

    fetchMock.mockResolvedValueOnce(Response.json({ accessToken: 'rotated-access-token' }));
    const result = await runCliCapture(['disconnect', '--json'], { env: loginEnv });
    expect(result.code, result.stdout).toBeNull();
    expect(readCloudConnection(location)).toBeNull();
    const [url, init] = fetchMock.mock.calls[4]!;
    expect(url.searchParams.get('idempotencyKey')).toBe(pending?.generation);
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer rotated-access-token');
    expect(fetchMock.mock.calls.map(([, call]) => call.method)).toEqual([
      'POST',
      'POST',
      'GET',
      'POST',
      'GET',
      'DELETE',
    ]);
  },
);

test.each(['accountId', 'id'] as const)(
  'refuses a stored login that uses a credential as its %s before POST',
  async (field) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const credential = 'echoed-refresh-credential';
    writeCliSession({
      stateDir: location.stateDir,
      session: {
        version: 2,
        id: 'fixture-login',
        cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
        refreshCredential: credential,
        createdAt: new Date().toISOString(),
        [field]: credential,
      },
    });
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json({ accessToken: 'fixture-access-token' }));
    const loginEnv = { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined };

    const result = await runCliCapture(connectArgs, { env: loginEnv });
    expect(JSON.parse(result.stdout).error.code).toBe('UNAUTHORIZED');
    expect(result.stdout + result.stderr).not.toContain(credential);
    expect(broker.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/api/control-plane/cli-session/refresh',
    ]);
    expect(readCloudConnection(location)).toBeNull();
  },
);

test.each([
  { kind: 'agent-device-daemon', attach: { daemonAuthToken: hostedDevice.id } },
  {
    kind: 'plugin',
    attach: {
      kind: 'plugin',
      plugin: '@agent-device/limrun',
      token: hostedDevice.id,
      expiresAt: hostedDevice.deadlineAt,
      data: { apiUrl: 'https://instance.example' },
    },
  },
])(
  'disconnect rejects a lookup ID that echoes the $kind attachment credential',
  async ({ kind, attach }) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const broker = stubCloudApi();
    await timeOutAllocation(env, broker);
    const pending = readCloudConnection(location);
    broker.mockResolvedValueOnce(
      Response.json({ id: hostedDevice.id, state: 'running', transport: kind, attach }),
    );

    const refused = await runCliCapture(['disconnect', '--json'], { env });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_session_invalid');
    expect(refused.stdout + refused.stderr).not.toContain(hostedDevice.id);
    expect(readCloudConnection(location)).toEqual(pending);
    expect(broker.mock.calls.map(([, request]) => request.method)).toEqual(['POST', 'GET', 'GET']);
  },
);

test('an inconclusive refusal to end an observed allocation keeps its lease ID', async () => {
  const env = cloudEnv();
  const fetchMock = stubCloudApi();
  timeOutNextCreate(
    fetchMock,
    Response.json(
      {
        error: 'allocation_in_progress',
        id: hostedDevice.id,
      },
      { status: 409 },
    ),
  );
  // The stopped connect's DELETE of the observed allocation fails, so the record keeps the ID.
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await runCliCapture(connectArgs, { env })).code).toBe(1);
  vi.restoreAllMocks();
  expect(readCloudConnection(locationOf(env))?.id).toBe(hostedDevice.id);
  fetchMock.mockResolvedValueOnce(Response.json({ error: 'rate_limited' }, { status: 429 }));
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBe(1);
  expect(readCloudConnection(locationOf(env))?.id).toBe(hostedDevice.id);
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  expect(fetchMock.mock.calls.at(-1)?.[0].pathname).toBe(`/v1/sessions/${hostedDevice.id}`);
});

async function bookExpiredUnboundUnfinishedProxyFront(phase: 'pending' | 'closing') {
  const env = cloudEnv();
  const location = locationOf(env);
  const front = withLeaseAllocation();
  const broker = stubCloudApi(proxyFrontDevice);
  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code).toBeNull();
  const opened = await runCliCapture(
    ['open', 'com.apple.Preferences', '--session', location.session, '--json'],
    { env, sendToDaemon: front },
  );
  expect(opened.code).toBeNull();
  const { accountBinding: _unbound, ...record } = readCloudConnection(location)!;
  writeCloudConnection(location, {
    ...record,
    phase,
    hostedLeaseId: 'proposed-lease-id',
    deadlineAt: new Date(Date.now() - 1000).toISOString(),
  });
  broker.mockClear();
  return { env, location, front, broker };
}

test.each([
  { phase: 'pending' as const, force: false },
  { phase: 'pending' as const, force: true },
  { phase: 'closing' as const, force: false },
  { phase: 'closing' as const, force: true },
])(
  'connect (force=$force) on an expired unbound $phase proxy-front booking refuses another account before any lease teardown',
  async ({ phase, force }) => {
    const { env, location, front, broker } = await bookExpiredUnboundUnfinishedProxyFront(phase);
    broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));

    const args = force ? [...connectArgs, '--force'] : connectArgs;
    const refused = await runCliCapture(args, {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'other-account-api-key' },
      sendToDaemon: front,
    });

    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_allocation_unconfirmed',
    );
    expect(refused.calls).toEqual([]);
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(true);
    expect(readCloudConnection(location)?.phase).toBe(phase);
    expect(readCloudConnection(location)?.accountBinding).toBeUndefined();
  },
);

test('connect on an expired unbound unfinished proxy-front booking releases its lease once the owner proves allocation and refuses unpaired state', async () => {
  const unpaired = await bookExpiredUnboundUnfinishedProxyFront('pending');
  writeCloudConnection(unpaired.location, {
    ...readCloudConnection(unpaired.location)!,
    generation: 'different-generation',
  });
  const blocked = await runCliCapture(connectArgs, {
    env: unpaired.env,
    sendToDaemon: unpaired.front,
  });
  expect(blocked.code).toBe(1);
  expect(JSON.parse(blocked.stdout).error.details.reason).toBe('cloud_connection_changed');
  expect(blocked.calls).toEqual([]);
  expect(unpaired.broker).not.toHaveBeenCalled();

  const owned = await bookExpiredUnboundUnfinishedProxyFront('pending');
  owned.broker.mockResolvedValueOnce(Response.json({ id: proxyFrontDevice.id, state: 'settled' }));
  const replaced = await runCliCapture(connectArgs, {
    env: owned.env,
    sendToDaemon: owned.front,
  });
  expect(replaced.code, replaced.stdout).toBeNull();
  expect(replaced.calls.map(({ command }) => command)).toContain('lease_release');
  expect(owned.broker.mock.calls.map(([, init]) => init.method)).not.toContain('DELETE');
});

test.each<{
  label: string;
  force: boolean;
  overrides?: { phase: 'closing'; rollback: true };
}>([
  { label: 'pending', force: false },
  { label: 'pending', force: true },
  { label: 'closing rollback', force: false, overrides: { phase: 'closing', rollback: true } },
  { label: 'closing rollback', force: true, overrides: { phase: 'closing', rollback: true } },
])(
  'connect (force=$force) clears an ID-less legacy $label reservation on canonical not_found and continues',
  async ({ force, overrides }) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const reservation = writeLegacyPending(env);
    if (overrides) writeCloudConnection(location, { ...reservation, ...overrides });
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));

    const result = await runCliCapture(force ? [...connectArgs, '--force'] : connectArgs, { env });
    expect(result.code, result.stdout).toBeNull();
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST']);
    const committed = readCloudConnection(location);
    expect(committed?.phase).toBe('committed');
    expect(committed?.generation).not.toBe(reservation.generation);
  },
);

test.each<{
  label: string;
  setup?: (location: ReturnType<typeof locationOf>) => void;
  response?: () => Response;
}>([
  { label: '500 lookup error', response: () => new Response(null, { status: 500 }) },
  {
    label: 'non-canonical 404',
    response: () => Response.json({ error: 'other' }, { status: 404 }),
  },
  {
    label: 'closing record without rollback',
    setup: (location) =>
      writeCloudConnection(location, { ...readCloudConnection(location)!, phase: 'closing' }),
  },
  {
    label: 'record with allocation ID',
    setup: (location) =>
      writeCloudConnection(location, { ...readCloudConnection(location)!, id: hostedDevice.id }),
  },
  {
    label: 'record with hostedLeaseId',
    setup: (location) =>
      writeCloudConnection(location, {
        ...readCloudConnection(location)!,
        hostedLeaseId: 'proposed-lease-id',
      }),
  },
  {
    label: 'reservation with attachment file',
    setup: (location) => fs.writeFileSync(cloudAttachmentPath(location), '{}', { mode: 0o600 }),
  },
  {
    label: 'broker allocation ID mismatch',
    setup: (location) =>
      writeCloudConnection(location, { ...readCloudConnection(location)!, id: hostedDevice.id }),
    response: () => Response.json({ id: '00000000-0000-4000-8000-000000000099', state: 'running' }),
  },
])(
  'connect keeps refusing an unbound pending reservation on $label',
  async ({ setup, response }) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const reservation = writeLegacyPending(env);
    setup?.(location);
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(
      response ? response() : Response.json({ error: 'not_found' }, { status: 404 }),
    );

    const refused = await runCliCapture(connectArgs, { env });
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_allocation_unconfirmed',
    );
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
    expect(readCloudConnection(location)?.generation).toBe(reservation.generation);
  },
);

test('connect ends an active broker allocation found for an ID-less legacy pending reservation', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const reservation = writeLegacyPending(env);
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json({ id: hostedDevice.id, state: 'running' }));
  broker.mockResolvedValueOnce(new Response(null, { status: 204 }));

  const result = await runCliCapture(connectArgs, { env });
  expect(result.code, result.stdout).toBeNull();
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'DELETE', 'POST']);
  expect(readCloudConnection(location)?.generation).not.toBe(reservation.generation);
});

test.each([
  { session: 'cloud-qa', force: false },
  { session: 'cloud-qa', force: true },
  { session: 'Cloud-QA', force: false },
])(
  'connect (session=$session, force=$force) refuses an ID-less pending reservation beside a legacy-transport saved connection',
  async ({ session, force }) => {
    const env = { ...cloudEnv(), AGENT_DEVICE_SESSION: session };
    const location = locationOf(env);
    const reservation = writeLegacyPending(env);
    const recordsDir = path.join(location.stateDir, 'remote-connections');
    fs.mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
    const legacyStatePath = path.join(recordsDir, `${session}.json`);
    fs.writeFileSync(
      legacyStatePath,
      JSON.stringify({
        version: 1,
        session,
        remoteConfigPath: path.join(
          location.stateDir,
          'remote-connections',
          'generated',
          'legacy.json',
        ),
        remoteConfigHash: 'hash',
        tenant: 'tenant',
        runId: 'run-1',
        leaseId: 'legacy-lease-id',
        cloudSession: {
          id: '00000000-0000-4000-8000-000000000077',
          baseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
          vendor: 'limrun',
          transport: 'limrun',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          generation: 'other-generation',
        },
        connectedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));

    const args = force
      ? [...connectArgs, '--session', session, '--force']
      : [...connectArgs, '--session', session];
    const refused = await runCliCapture(args, { env });
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.details.reason).toBe(
      'cloud_connection_allocation_unconfirmed',
    );
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
    expect(readCloudConnection(location)?.generation).toBe(reservation.generation);
    expect(fs.existsSync(legacyStatePath)).toBe(true);
  },
);
