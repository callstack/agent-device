import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync, selectPlugin } from '@agent-device/test-kit';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { replacePluginAttachment } from '../cli/connection/cloud-attachment.ts';
import { lookupCloudSession } from '../cli/connection/cloud-session-api.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
  withConnectionLock,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedReadinessReply, runCliCapture } from './cli-capture.ts';
import { cloudEnv, hostedDevice, locationOf, stubCloudApi } from './cli-cloud-session.fixtures.ts';

// A plugin that asks for the direct attachment. Core never names the vendor behind it.
const PACKAGE = '@fixture-vendor/direct-device';
const PROVIDER = 'fixture-direct';
const token = 'rdt_FAKE0000000000000000000000000001';
const renewedToken = 'rdt_FAKE0000000000000000000000000002';
const newestToken = 'rdt_FAKE0000000000000000000000000003';
const DATA = {
  deviceProxyUrl: 'https://vendor.example/api/v1/execution/device-proxy/wr_FAKE000000',
  deviceSessionUrl: 'https://vendor.example/api/v1/execution/device-sessions/ds_FAKE000000',
};

const { stop } = vi.hoisted(() => ({ stop: vi.fn(async () => undefined) }));

vi.mock('@agent-device/daemon-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-client')>()),
  stopRecordedDaemon: stop,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  stop.mockReset();
});

function fixtureEnv() {
  const home = mkdtempForTestSync('direct-plugin-home-');
  selectPlugin(
    home,
    PACKAGE,
    `const runtime = () => ({
      runtime: { provider: ${JSON.stringify(PROVIDER)},
        ownsDevice: () => false, getInteractor: () => undefined,
        deviceInventoryProvider: async () => [], leaseLifecycle: {}, shutdown: async () => {} },
      platformModule: { owner: { kind: 'provider-runtime', provider: ${JSON.stringify(PROVIDER)}, instance: 'fixture' },
        loadRuntime: async () => { throw new Error('lazy'); } },
    });
    export default () => ({
      apiVersion: 3,
      contributes: [{
        kind: 'provider',
        provider: ${JSON.stringify(PROVIDER)},
        credentials: { variables: ['FIXTURE_DIRECT_KEY'] },
        hostedAttachment: {
          attachMode: 'direct',
          inspect: () => ({ target: 'mobile', assignment: 'fixture-device' }),
          bind: async () => runtime(),
        },
        setup: async () => runtime(),
      }],
    });`,
  );
  return { ...cloudEnv(), AGENT_DEVICE_HOME: home };
}

const fiveMinutes = 5 * 60_000;

/** A direct attachment: no route, the vendor URLs in `data`, and a credential past the deadline. */
function directSession(credential = token, expiresAt?: string) {
  return {
    ...hostedDevice,
    vendor: 'fixture-offering',
    transport: 'plugin',
    platform: 'android',
    attach: {
      kind: 'plugin',
      plugin: PACKAGE,
      token: credential,
      expiresAt:
        expiresAt ?? new Date(Date.parse(hostedDevice.deadlineAt) + fiveMinutes).toISOString(),
      data: DATA,
    },
  };
}

type Reply = Response | (() => Response | Promise<Response>);
type Call = { method: string; url: URL; body?: unknown };

/** The cloud API: one create answer, reattach answers in order, and 204 for every release. */
function stubCloud(created: () => Response, reattach: Reply[] = []) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push({
      method: init.method ?? 'GET',
      url,
      body: init.body && JSON.parse(String(init.body)),
    });
    if (init.method === 'POST' && url.pathname.endsWith('/readiness'))
      return new Response(null, { status: 204 });
    if (url.pathname === '/v1/sessions/readiness') return Response.json({}, { status: 404 });
    if (init.method === 'POST') return created();
    if (init.method === 'GET' && url.searchParams.get('attach') === '1') {
      const next = reattach.shift();
      if (!next) throw new Error('unexpected reattach');
      return typeof next === 'function' ? await next() : next;
    }
    if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  return {
    calls,
    reattaches: () => calls.filter(({ url }) => url.searchParams.get('attach') === '1'),
  };
}

const connect = ['connect', 'cloud', '--platform', 'android', '--json'];

const tokenRejected = {
  ok: false as const,
  error: {
    code: 'UNAUTHORIZED',
    message: 'rejected',
    details: { reason: 'cloud_attachment_token_rejected' },
  },
};

/** A connect whose first readiness probe meets a rejected credential. */
async function connectRejectedOnce(env: ReturnType<typeof fixtureEnv>) {
  let rejected = false;
  return await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'settings' && !rejected) {
        rejected = true;
        return tokenRejected;
      }
      return hostedReadinessReply(req) ?? { ok: true, data: {} };
    },
  });
}

function saved(env: ReturnType<typeof fixtureEnv>) {
  return JSON.parse(fs.readFileSync(cloudAttachmentPath(locationOf(env)), 'utf8'));
}

function savedFiles(directory: string): string[] {
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

test('connect asks for the direct attachment and saves it as received, ending at the deadline', async () => {
  const env = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud(() => Response.json(directSession(), { status: 201 }));

  const connected = await runCliCapture(connect, { env });

  expect(connected.code, connected.stdout).toBeNull();
  const offered = { kind: 'plugin', plugin: PACKAGE, mode: 'direct' };
  const readiness = cloud.calls.find(({ url }) => url.pathname === '/v1/sessions/readiness');
  expect(JSON.parse(readiness?.url.searchParams.get('accepts') ?? 'null')).toEqual([
    'agent-device-daemon',
    offered,
  ]);
  const create = cloud.calls.find(({ method }) => method === 'POST');
  expect(create?.body).toMatchObject({ accepts: ['agent-device-daemon', offered] });
  expect(saved(env).attach).toEqual({
    kind: 'plugin',
    plugin: PACKAGE,
    token,
    expiresAt: new Date(hostedDevice.deadlineAt).toISOString(),
    data: DATA,
  });
  expect(connected.stdout + connected.stderr).not.toContain(token);
  const holders = savedFiles(location.stateDir).filter((file) =>
    fs.readFileSync(file, 'utf8').includes(token),
  );
  expect(holders).toEqual([cloudAttachmentPath(location)]);
});

test('a rejected direct credential reattaches once with attachMode=direct and retries on the new token', async () => {
  const env = fixtureEnv();
  const cloud = stubCloud(
    () => Response.json(directSession(), { status: 201 }),
    [Response.json(directSession(renewedToken))],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const retried = await connectRejectedOnce(env);

  expect(retried.code, retried.stdout).toBeNull();
  expect(cloud.reattaches().map(({ url }) => url.search)).toEqual(['?attach=1&attachMode=direct']);
  expect(saved(env)).toMatchObject({ revision: 2, attach: { token: renewedToken, data: DATA } });
  expect(readCloudConnection(locationOf(env))?.attachmentRefresh).toBeUndefined();
  expect(retried.stdout + retried.stderr).not.toContain(renewedToken);
  // The session is never stopped: only disconnect ends it, through the cloud service.
  expect(cloud.calls.some(({ method }) => method === 'DELETE')).toBe(false);
});

test('a first connect whose probe rejects the new credential renews once and commits', async () => {
  const env = fixtureEnv();
  const cloud = stubCloud(
    () => Response.json(directSession(), { status: 201 }),
    [Response.json(directSession(renewedToken))],
  );

  const connected = await connectRejectedOnce(env);

  expect(connected.code, connected.stdout).toBeNull();
  expect(cloud.reattaches().map(({ url }) => url.search)).toEqual(['?attach=1&attachMode=direct']);
  expect(saved(env)).toMatchObject({ revision: 2, attach: { token: renewedToken } });
  const record = readCloudConnection(locationOf(env));
  expect(record).toMatchObject({ phase: 'committed' });
  expect(record?.attachmentRefresh).toBeUndefined();
  expect(cloud.calls.some(({ method }) => method === 'DELETE')).toBe(false);
});

test('a first connect whose probe rejects the renewed credential too rolls back', async () => {
  const env = fixtureEnv();
  const cloud = stubCloud(
    () => Response.json(directSession(), { status: 201 }),
    [Response.json(directSession(renewedToken))],
  );

  const failed = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings'
        ? tokenRejected
        : (hostedReadinessReply(req) ?? { ok: true, data: {} }),
  });

  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.stdout).error.details.reason).toBe('cloud_attachment_token_rejected');
  expect(cloud.reattaches()).toHaveLength(1);
  expect(cloud.calls.at(-1)?.method).toBe('DELETE');
});

test('a direct credential that ends soon is renewed before it expires', async () => {
  const env = fixtureEnv();
  const soon = new Date(Date.now() + 60_000).toISOString();
  const cloud = stubCloud(
    () => Response.json(directSession(token, soon), { status: 201 }),
    [Response.json(directSession(renewedToken))],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const renewed = await runCliCapture(connect, { env });

  expect(renewed.code, renewed.stdout).toBeNull();
  expect(cloud.reattaches()).toHaveLength(1);
  expect(saved(env)).toMatchObject({ revision: 2, attach: { token: renewedToken } });
});

test('a pre-expiry renewal the vendor cannot serve keeps the saved credential in use', async () => {
  const env = fixtureEnv();
  const soon = new Date(Date.now() + 60_000).toISOString();
  const cloud = stubCloud(
    () => Response.json(directSession(token, soon), { status: 201 }),
    [Response.json({ error: 'vendor_unavailable' }, { status: 503 })],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const kept = await runCliCapture(connect, { env });

  expect(kept.code, kept.stdout).toBeNull();
  expect(cloud.reattaches()).toHaveLength(1);
  expect(saved(env)).toMatchObject({ revision: 1, attach: { token } });
  expect(readCloudConnection(locationOf(env))?.attachmentRefresh).toBeUndefined();
});

test('a probe rejection after a refused renewal surfaces the refusal without a second reattach', async () => {
  const env = fixtureEnv();
  const soon = new Date(Date.now() + 60_000).toISOString();
  const cloud = stubCloud(
    () => Response.json(directSession(token, soon), { status: 201 }),
    [Response.json({ error: 'vendor_unavailable' }, { status: 503 })],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const refused = await connectRejectedOnce(env);

  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    retriable: true,
    details: { reason: 'vendor_unavailable' },
  });
  expect(cloud.reattaches()).toHaveLength(1);
});

test('a credential that ends at the booking deadline is not renewed early', async () => {
  const env = fixtureEnv();
  const cloud = stubCloud(() => Response.json(directSession(), { status: 201 }));
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(hostedDevice.deadlineAt) - 60_000);

  const again = await runCliCapture(connect, { env });

  vi.restoreAllMocks();
  expect(again.code, again.stdout).toBeNull();
  expect(cloud.reattaches()).toHaveLength(0);
});

test('a connect that waits on a running renewal keeps the newest token and reattaches nothing', async () => {
  const env = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud(() => Response.json(directSession(), { status: 201 }));
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  const generation = readCloudConnection(location)!.generation;
  let release!: () => void;
  let acquired!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const owned = new Promise<void>((resolve) => (acquired = resolve));
  // Another connect holds the session lock while its reattach saves the newest revision.
  const other = withConnectionLock(location.stateDir, location.session, async () => {
    acquired();
    await held;
    const newest = { ...directSession(newestToken).attach, expiresAt: hostedDevice.deadlineAt };
    replacePluginAttachment(location, generation, newest as never, 2);
  });

  // The connect starts only once the other owner holds the lock, so it cannot take it first.
  await owned;
  let released = false;
  const probedBeforeRelease: string[] = [];
  const waiting = runCliCapture(connect, {
    env,
    sendToDaemon: async (req) => {
      if (!released) probedBeforeRelease.push(req.command);
      return hostedReadinessReply(req) ?? { ok: true, data: {} };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  released = true;
  release();
  await other;
  const result = await waiting;

  expect(result.code, result.stdout).toBeNull();
  expect(probedBeforeRelease).toEqual([]);
  expect(result.calls.length).toBeGreaterThan(0);
  expect(cloud.reattaches()).toHaveLength(0);
  expect(saved(env)).toMatchObject({ revision: 2, attach: { token: newestToken } });
});

test.each([
  [{ error: 'session_not_running' }, 'cloud_session_ended'],
  [{ error: 'session_not_running', id: hostedDevice.id, state: 'settled' }, 'cloud_session_ended'],
  // A refusal that names another booking or a live state does not end this one.
  [{ error: 'session_not_running', id: '00000000-0000-4000-8000-000000000009' }, undefined],
  [{ error: 'session_not_running', state: 'running' }, undefined],
])('a reattach 409 %o reports %s', async (body, reason) => {
  const env = fixtureEnv();
  stubCloud(
    () => Response.json(directSession(), { status: 201 }),
    [Response.json(body, { status: 409 })],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const ended = await connectRejectedOnce(env);

  expect(ended.code).toBe(1);
  expect(JSON.parse(ended.stdout).error.details.reason).toBe(reason);
});

test('a reattach the vendor cannot serve keeps the session and the fence', async () => {
  const env = fixtureEnv();
  const cloud = stubCloud(
    () => Response.json(directSession(), { status: 201 }),
    [Response.json({ error: 'vendor_unavailable' }, { status: 503 })],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const refused = await connectRejectedOnce(env);

  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    retriable: true,
    details: { reason: 'vendor_unavailable' },
    hint: expect.stringMatching(/keeps running/),
  });
  expect(readCloudConnection(locationOf(env))?.attachmentRefresh).toEqual({ revision: 2 });
  expect(cloud.calls.some(({ method }) => method === 'DELETE')).toBe(false);
  expect(readRemoteConnectionState(locationOf(env))?.cloudSession?.id).toBe(hostedDevice.id);
});

test('rejects a session state inherited from the object prototype', async () => {
  const access = { cloudBaseUrl: 'https://cloud.example', accessToken: 'test-cloud-key' };
  const body = { id: hostedDevice.id, state: 'constructor' };
  stubCloudApi().mockResolvedValueOnce(Response.json(body));
  await expect(lookupCloudSession(access, 'booking-key')).rejects.toMatchObject({
    details: { reason: 'cloud_session_invalid' },
  });
});

function refuseBooking(message: string, retryAfter = '37', preload = false) {
  const error = preload ? 'app_preload_failed' : 'vendor_unavailable';
  return stubCloud(() =>
    Response.json(
      { error, message },
      { status: preload ? 502 : 503, headers: { 'Retry-After': retryAfter } },
    ),
  );
}

test.each([
  'All matching devices are busy.',
  'All devices are busy. Try again in 37 seconds.',
  'Busy? Try again soon; we’ll let you know!',
])('shows plain service prose in text and JSON: %s', async (message) => {
  const env = fixtureEnv();
  const cloud = refuseBooking(message);
  const refused = await runCliCapture(connect, { env });
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    message: expect.stringContaining(message),
    details: { reason: 'vendor_unavailable', status: 503, retryAfterSeconds: 37 },
    retriable: true,
  });
  expect(
    cloud.calls.filter(({ method, url }) => method === 'POST' && url.pathname === '/v1/sessions'),
  ).toHaveLength(1);
  const text = await runCliCapture(connect.slice(0, -1), { env });
  expect(text.stderr).toContain(message);
  expect(text.stderr).toContain('vendor_unavailable');
  expect(text.stderr).toContain('37 s');
});

const appUrl = 'https://archives.example/app.zip';
test.each([
  appUrl,
  'https://viewer.example/private',
  'token=secret',
  '{"secret":"private"}',
  'Bearer another-secret',
  "Rejected Bearer '-vQxK--jYpTuHLdWfYgH-A'.",
  'Rejected bEaReR.',
  'cloud-api-test-key',
  token,
  'abcdefghijklmnopqrstuvwxy',
  'A7-xQ9',
  '482913',
  'www.example.com',
  'X-Api-Key: vQxK-jYpT',
  '()()()',
  'wait:now',
  'busy,now',
  'why?now',
  'wait!now',
  'wait;now',
  'broken\nline',
  'a '.repeat(150) + 'b',
  'x'.repeat(100_000),
])('withholds unsafe booking prose in text and JSON (case %#)', async (message) => {
  const env = fixtureEnv();
  const preload = message === appUrl;
  refuseBooking(message, '12', preload);
  for (const json of [true, false]) {
    const args = json ? connect : connect.slice(0, -1);
    const refused = await runCliCapture(preload ? [...args, '--app-url', appUrl] : args, { env });
    const output = refused.stdout + refused.stderr;
    expect(output).not.toContain(message);
    expect(output).toContain(
      preload ? 'could not preload the app' : 'busy device or a provider outage',
    );
    expect(output).toContain('12 s');
    if (preload) expect(output).toContain('Check that --app-url serves the app archive');
    if (json)
      expect(JSON.parse(refused.stdout).error.details).toMatchObject({
        reason: preload ? 'app_preload_failed' : 'vendor_unavailable',
        retryAfterSeconds: 12,
      });
  }
});

test.each(['1.5', 'Wed, 21 Oct 2026 07:28:00 GMT', '9007199254740993', '86400', '86401'])(
  'accepts the prose limits and bounds the retry delay %s',
  async (delay) => {
    const env = fixtureEnv();
    const message = 'abcdefghijklmnopqrstuvwx '.repeat(11) + 'It’s busy; wait 1234 s...';
    expect(message).toHaveLength(300);
    refuseBooking(message, delay);
    const refused = await runCliCapture(connect, { env });
    const error = JSON.parse(refused.stdout).error;
    expect(error.message).toContain(message);
    if (delay === '86400') expect(error.details.retryAfterSeconds).toBe(86400);
    else {
      expect(error.details).not.toHaveProperty('retryAfterSeconds');
      expect(refused.stdout).not.toContain(delay);
    }
  },
);

test.each([undefined, '23'])(
  'keeps booking advice at unconfirmed cleanup with no message and Retry-After %s',
  async (delay) => {
    const env = fixtureEnv();
    const api = stubCloudApi();
    api.mockResolvedValueOnce(
      Response.json(
        { error: 'vendor_unavailable' },
        { status: 503, headers: delay ? { 'Retry-After': delay } : {} },
      ),
    );
    api.mockResolvedValue(new Response(null, { status: 503 }));
    const refused = await runCliCapture(connect.slice(0, -1), { env });
    expect(refused.stderr).toContain('disconnect');
    if (delay) expect(refused.stderr).toContain('23 s');
    expect(refused.stderr).toContain('--vendor');
  },
);

const UPGRADE_MESSAGE = 'Revyl needs a newer client: upgrade agent-device to 0.22.2 or later.';
const UPGRADE_COMMAND = 'Run npm install -g agent-device@latest.';
const SERVER_HINT = `${UPGRADE_MESSAGE} ${UPGRADE_COMMAND}`;
const GENERIC_HINT = `Upgrade agent-device to the latest version. ${UPGRADE_COMMAND}`;
const REVYL_PACKAGE = '@agent-device/revyl';

function upgradeRequired(fields: { message?: string; requiredPackage?: string } = {}) {
  const body = { error: 'client_upgrade_required', requiredPackage: REVYL_PACKAGE, ...fields };
  return Response.json(body, { status: 422 });
}

function upgradeError(stdout: string) {
  return JSON.parse(stdout).error as { hint?: string; details: Record<string, unknown> };
}

function expectUpgradeRequired(stdout: string, hint: string) {
  expect(upgradeError(stdout)).toMatchObject({
    details: { reason: 'client_upgrade_required', requiredPackage: REVYL_PACKAGE },
    hint,
  });
}

/** The cloud API whose readiness check answers `readiness`; every other call books nothing. */
function stubReadiness(readiness: () => Response) {
  const calls: { method: string; url: URL }[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push({ method: init.method ?? 'GET', url });
    if (url.pathname === '/v1/sessions/readiness') return readiness();
    return new Response(null, { status: 204 });
  });
  return calls;
}

test.each([
  [UPGRADE_MESSAGE, SERVER_HINT],
  [undefined, GENERIC_HINT],
])(
  'a create refused with client_upgrade_required and message %o names the upgrade',
  async (message, hint) => {
    const env = fixtureEnv();
    stubCloud(() => upgradeRequired(message === undefined ? {} : { message }));

    const refused = await runCliCapture(connect, { env });

    expect(refused.code).toBe(1);
    expectUpgradeRequired(refused.stdout, hint);
  },
);

test('a readiness check refused with client_upgrade_required fails before any booking', async () => {
  const env = fixtureEnv();
  const calls = stubReadiness(() => upgradeRequired({ message: UPGRADE_MESSAGE }));

  const refused = await runCliCapture(connect, { env });

  expect(refused.code).toBe(1);
  expectUpgradeRequired(refused.stdout, SERVER_HINT);
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

test('a client_upgrade_required refusal that echoes the cloud key shows neither the key nor its text', async () => {
  const env = fixtureEnv();
  const key = env.AGENT_DEVICE_CLOUD_API_KEY;
  stubReadiness(() =>
    upgradeRequired({ message: `Upgrade the client for key ${key}.`, requiredPackage: key }),
  );

  const refused = await runCliCapture(connect, { env });

  expect(refused.code).toBe(1);
  const error = upgradeError(refused.stdout);
  expect(error).toMatchObject({
    details: { reason: 'client_upgrade_required' },
    hint: GENERIC_HINT,
  });
  expect(error.details.requiredPackage).toBeUndefined();
  expect(refused.stdout + refused.stderr).not.toContain(key);
});

test('a reattach refused with client_upgrade_required names the upgrade', async () => {
  const env = fixtureEnv();
  stubCloud(
    () => Response.json(directSession(), { status: 201 }),
    [upgradeRequired({ message: UPGRADE_MESSAGE })],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const refused = await connectRejectedOnce(env);

  expect(refused.code).toBe(1);
  expectUpgradeRequired(refused.stdout, SERVER_HINT);
});

test('a pre-expiry renewal refused with client_upgrade_required keeps the saved credential in use', async () => {
  const env = fixtureEnv();
  const soon = new Date(Date.now() + 60_000).toISOString();
  const cloud = stubCloud(
    () => Response.json(directSession(token, soon), { status: 201 }),
    [upgradeRequired({ message: UPGRADE_MESSAGE })],
  );
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const kept = await runCliCapture(connect, { env });

  expect(kept.code, kept.stdout).toBeNull();
  expect(cloud.reattaches()).toHaveLength(1);
  expect(saved(env)).toMatchObject({ revision: 1, attach: { token } });
  expect(readCloudConnection(locationOf(env))?.attachmentRefresh).toBeUndefined();
});

test('a saved attachment that still carries a service route is refused with the reconnect hint', async () => {
  const env = fixtureEnv();
  const cloud = stubCloud(() => Response.json(directSession(), { status: 201 }));
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  const sidecar = saved(env);
  sidecar.attach.proxyPath = `/v1/sessions/${hostedDevice.id}/fixture`;
  fs.writeFileSync(cloudAttachmentPath(locationOf(env)), JSON.stringify(sidecar));

  const refused = await runCliCapture(connect, { env });

  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    details: { reason: 'cloud_attachment_unavailable' },
    hint: 'Run agent-device disconnect in this session, then reconnect.',
  });
  expect(cloud.reattaches()).toHaveLength(0);
});
