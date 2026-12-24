import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { isProviderInstanceEndedError } from '@agent-device/contracts/lease-scope';
import type { AppError } from '@agent-device/kernel/errors';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import { revylLease } from './revyl-backend.fixtures.ts';
import revyl from './index.ts';
import type { RevylRuntime } from './runtime.ts';
import { deployRevylApp } from './deployment.ts';
import { routeStorageTo } from './upload-storage.fixtures.ts';

// A booked session's attachment: both Revyl URLs in `data`. All values are fake.
const SESSION = '00000000-0000-4000-8000-000000000001';
const TOKEN = 'rdt_FAKE0000000000000000000000000000';
const REVYL = 'https://backend.revyl.ai';
const PROXY = '/api/v1/execution/device-proxy/wr_FAKE000000';
const DEVICE_SESSION = '/api/v1/execution/device-sessions/ds_FAKE000000';
const UPLOAD_PATH = '/storage/put';
const ROUTER = 'https://api.agent-device.dev';
const ROUTER_UPLOAD = `/v1/sessions/${SESSION}/revyl/upload-url`;
const ROUTER_INSTALL = `/v1/sessions/${SESSION}/revyl/install`;
const UPLOAD_TOKEN = `rut_${'A'.repeat(43)}`;
const UPLOAD_DATA = {
  deviceProxyUrl: `${REVYL}${PROXY}`,
  deviceSessionUrl: `${REVYL}${DEVICE_SESSION}`,
  uploadUrlEndpoint: `${ROUTER}${ROUTER_UPLOAD}`,
  uploadToken: UPLOAD_TOKEN,
};
const ROUTER_DATA = { ...UPLOAD_DATA, installEndpoint: `${ROUTER}${ROUTER_INSTALL}` };

type Answer = { status?: number; body?: unknown };
type Seen = { method: string; url: string; authorization?: string; agent?: string; body?: string };

const servers: http.Server[] = [];
const runtimes: RevylRuntime[] = [];
const refreshDiagnostic = vi.fn();

afterEach(async () => {
  vi.restoreAllMocks();
  refreshDiagnostic.mockClear();
  await Promise.all(runtimes.splice(0).map(async (runtime) => await runtime.shutdown()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const hosted = (() => {
  const [contribution] = revyl().contributes;
  if (contribution?.kind !== 'provider' || !contribution.hostedAttachment)
    throw new Error('Revyl declares hostedAttachment');
  return contribution.hostedAttachment;
})();

function directInput(change: Partial<AttachmentInput> = {}): AttachmentInput {
  return {
    sessionId: SESSION,
    platform: 'android',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    token: TOKEN,
    data: { deviceProxyUrl: `${REVYL}${PROXY}`, deviceSessionUrl: `${REVYL}${DEVICE_SESSION}` },
    ...change,
  };
}

const UPLOAD_URL_ANSWER = {
  upload_url: `https://storage.test${UPLOAD_PATH}`,
  download_url: 'https://storage.test/build',
};

/**
 * Revyl as the direct attachment reaches it: every fetch to the Revyl origin is answered here, and
 * the storage upload reaches the same fixture server.
 */
async function fakeRevyl(respond: Record<string, Answer> = {}) {
  const seen: Seen[] = [];
  const answers: Record<string, Answer> = {
    [`GET ${PROXY}/health`]: {
      body: { device_connected: true, screen_width: 1080, screen_height: 2400 },
    },
    [`POST ${PROXY}/tap`]: { body: { success: true } },
    [`GET ${PROXY}/appearance`]: { body: { success: true, appearance: 'light' } },
    [`POST ${DEVICE_SESSION}/artifacts/upload-url`]: { body: UPLOAD_URL_ANSWER },
    [`POST ${ROUTER_UPLOAD}`]: { body: UPLOAD_URL_ANSWER },
    [`POST ${ROUTER_INSTALL}`]: { body: { install_id: 'install-1', status: 'accepted' } },
    [`POST ${PROXY}/install_async`]: { body: { install_id: 'install-1', status: 'accepted' } },
    [`GET ${PROXY}/install_status/install-1`]: {
      body: {
        install_id: 'install-1',
        status: 'completed',
        result: { success: true, package_name: 'com.example.app' },
      },
    },
    ...respond,
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    seen.push({
      method: init?.method ?? 'GET',
      url: url.href,
      authorization: headers.get('authorization') ?? undefined,
      agent: headers.get('x-revyl-agent') ?? undefined,
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
    });
    assert.equal(init?.redirect, 'error');
    const answer = answers[`${init?.method ?? 'GET'} ${url.pathname}`] ?? { status: 404 };
    return Response.json(answer.body ?? { detail: 'not found' }, { status: answer.status ?? 200 });
  });
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      seen.push({
        method: request.method ?? '',
        url: `storage${request.url}`,
        authorization: request.headers.authorization,
      });
      response.writeHead(200).end('{}');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  routeStorageTo(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return { seen, calls: () => seen.map(({ method, url }) => `${method} ${url}`) };
}

async function directRuntime(
  change: Partial<AttachmentInput> = {},
  env: Record<string, string | undefined> = {},
) {
  const host = {
    env,
    diagnostics: { emit: refreshDiagnostic },
    clientVersion: '0.0.0-test',
  } as unknown as ProviderPluginHost;
  const { runtime } = await hosted.bind(host, directInput(change));
  runtimes.push(runtime as RevylRuntime);
  return runtime as RevylRuntime;
}

async function liveDevice(runtime: RevylRuntime) {
  await runtime.leaseLifecycle?.allocate?.(revylLease('android'));
  const device = (
    await runtime.deviceInventoryProvider?.({
      leaseProvider: 'revyl',
      leaseId: 'lease-1',
      platform: 'android',
    })
  )?.[0];
  assert.ok(device, 'Expected the attached session to be listed.');
  return device;
}

function details(error: unknown): { code?: string; reason?: unknown } {
  const typed = error as { code?: string; details?: { reason?: unknown } };
  return { code: typed.code, reason: typed.details?.reason };
}

/** Waits, in real time, until Revyl has seen `count` calls that end with `suffix`. */
async function untilSeen(calls: () => string[], suffix: string, count: number) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (calls().filter((call) => call.endsWith(suffix)).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Expected ${count} calls ending with ${suffix}.`);
}

/** Everything an error shows: its message, its details, and its cause chain. */
function shown(error: unknown): string {
  const typed = error as { message?: string; details?: unknown; cause?: unknown };
  return JSON.stringify({
    message: typed.message,
    details: typed.details,
    cause: String(typed.cause),
  });
}

test('the plugin asks for the direct attachment', () => {
  assert.equal(hosted.attachMode, 'direct');
});

test('inspect names the device proxy URL as the assignment of a direct attachment', () => {
  assert.deepEqual(hosted.inspect(directInput()), {
    target: 'mobile',
    assignment: `${REVYL}${PROXY}`,
  });
});

test.each([
  `http://backend.revyl.ai${PROXY}`,
  `https://backend.revyl.ai:8443${PROXY}`,
  `https://backend.revyl.ai.attacker.example${PROXY}`,
  `https://attacker.example${PROXY}`,
])('inspect refuses the device proxy URL %s by its origin', (deviceProxyUrl) => {
  const input = directInput({
    data: { deviceProxyUrl, deviceSessionUrl: `${REVYL}${DEVICE_SESSION}` },
  });
  assert.throws(
    () => hosted.inspect(input),
    (error: unknown) => {
      assert.equal(details(error).reason, 'provider-attachment-origin-refused');
      assert.doesNotMatch(shown(error), new RegExp(TOKEN));
      return true;
    },
  );
});

test('inspect refuses a device session URL off the Revyl origin', () => {
  const data = {
    deviceProxyUrl: `${REVYL}${PROXY}`,
    deviceSessionUrl: `https://attacker.example${DEVICE_SESSION}`,
  };
  assert.throws(
    () => hosted.inspect(directInput({ data })),
    (error: unknown) => details(error).reason === 'provider-attachment-origin-refused',
  );
});

test('inspect admits any plain segments under the execution API', () => {
  const deviceProxyUrl = `${REVYL}/api/v1/execution/workers/wr_FAKE000000/proxy`;
  const data = { deviceProxyUrl, deviceSessionUrl: `${REVYL}/api/v1/execution/sessions/ds.FAKE` };
  assert.deepEqual(hosted.inspect(directInput({ data })), {
    target: 'mobile',
    assignment: deviceProxyUrl,
  });
});

const withSession = (deviceProxyUrl: string) => ({
  deviceProxyUrl,
  deviceSessionUrl: `${REVYL}${DEVICE_SESSION}`,
});

test.each<Record<string, string>>([
  { deviceProxyUrl: `${REVYL}${PROXY}` },
  withSession(`https://user:pass@backend.revyl.ai${PROXY}`),
  withSession('not a url'),
  withSession(`${REVYL}/api/v1/execution/device-proxy/../../../entity/users`),
  withSession(`${REVYL}/api/v1/execution/%2e%2e/entity`),
  withSession(`${REVYL}/api/v1/execution/device-proxy/wr_FAKE%2F..%2Fstop`),
  withSession(`${REVYL}/api/v1/execution/.hidden`),
  withSession(`${REVYL}/api/v1/execution`),
  withSession(`${REVYL}/api/v1/execution/`),
  withSession(`${REVYL}/api/v1/entity/users`),
  withSession(`${REVYL}/api/v1/execution-other/x`),
  withSession(`${REVYL}${PROXY}?x=1`),
  withSession(`${REVYL}${PROXY}#x`),
  { deviceProxyUrl: `${REVYL}${PROXY}`, deviceSessionUrl: `${REVYL}/api/v1/entity/users` },
  { deviceProxyUrl: `${REVYL}${PROXY}`, deviceSessionUrl: 'not a url' },
  // The empty data of an attachment saved before the service sent only Revyl URLs.
  {},
  { apiUrl: 'https://elsewhere.example' },
])('inspect refuses the data %o and asks for a reconnect', (data) => {
  assert.throws(
    () => hosted.inspect(directInput({ data })),
    (error: unknown) => {
      assert.equal(details(error).reason, 'provider-attachment-invalid');
      assert.match(String((error as AppError).details?.hint), /disconnect .* connect again/);
      return true;
    },
  );
});

test.each([{ platform: 'tvos' as never }, { sessionId: 'a b' }])('inspect refuses %o', (change) => {
  assert.throws(
    () => hosted.inspect(directInput(change)),
    (error: unknown) => details(error).reason === 'provider-attachment-invalid',
  );
});

test('bind refuses an expired token with the shared reason', async () => {
  await assert.rejects(
    async () => await directRuntime({ expiresAt: new Date(Date.now() - 1_000).toISOString() }),
    (error: unknown) => details(error).reason === 'cloud_attachment_token_rejected',
  );
});

test('a bound runtime ignores an ambient Revyl key and has no call that rents a session', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime({}, { REVYL_API_KEY: 'own-account-key' });
  const device = await liveDevice(runtime);
  const client = runtime.getDeploymentSession(device)?.client;

  assert.equal(device.name, `Revyl android ${SESSION}`);
  assert.deepEqual(
    revylBackend.seen.map(({ authorization }) => authorization),
    [`Bearer ${TOKEN}`],
  );
  for (const rental of [
    'startDevice',
    'getWorkerConnection',
    'stopDeviceSession',
    'verifyCredentials',
  ])
    assert.equal(rental in (client ?? {}), false, rental);
});

test('a second lease cannot take a session another lease holds', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime();
  await liveDevice(runtime);

  await assert.rejects(
    async () => await runtime.leaseLifecycle?.allocate?.(revylLease('android', 'lease-2')),
    (error: unknown) => details(error).code === 'DEVICE_IN_USE',
  );
  assert.deepEqual(revylBackend.calls(), [`GET ${REVYL}${PROXY}/health`]);
});

test('two leases that start at once cannot both take the session', async () => {
  await fakeRevyl();
  const runtime = await directRuntime();

  const outcomes = await Promise.allSettled([
    runtime.leaseLifecycle?.allocate?.(revylLease('android', 'lease-1')),
    runtime.leaseLifecycle?.allocate?.(revylLease('android', 'lease-2')),
  ]);

  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const refused = outcomes.find((outcome) => outcome.status === 'rejected');
  assert.equal(details(refused?.reason).code, 'DEVICE_IN_USE');
});

test('a session whose device is not connected is not bound', async () => {
  await fakeRevyl({ [`GET ${PROXY}/health`]: { body: { device_connected: false } } });
  const runtime = await directRuntime();

  await assert.rejects(
    async () => await runtime.leaseLifecycle?.allocate?.(revylLease('android')),
    (error: unknown) => details(error).reason === 'provider-not-ready',
  );
});

test('a direct attachment sends device actions and the upload straight to Revyl with the token', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime();
  const device = await liveDevice(runtime);
  await runtime.getInteractor(device)?.tap(100, 200);
  const session = runtime.getDeploymentSession(device);
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-direct-apk-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');

  await deployRevylApp(session, apk, {}, new AbortController().signal);

  assert.deepEqual(revylBackend.calls(), [
    `GET ${REVYL}${PROXY}/health`,
    `POST ${REVYL}${PROXY}/tap`,
    `POST ${REVYL}${DEVICE_SESSION}/artifacts/upload-url`,
    `PUT storage${UPLOAD_PATH}`,
    `POST ${REVYL}${PROXY}/install_async`,
    `GET ${REVYL}${PROXY}/install_status/install-1`,
  ]);
  for (const call of revylBackend.seen.filter(({ url }) => URL.parse(url)?.origin === REVYL)) {
    assert.equal(call.authorization, `Bearer ${TOKEN}`, call.url);
    assert.equal(call.agent, 'agent-device', call.url);
  }
  // The presigned upload carries its own authorization, never the session token.
  assert.equal(revylBackend.seen[3]?.authorization, undefined);
});

test('a replacement iOS runtime refreshes on its first attachment and stops on shutdown', async () => {
  const backend = await fakeRevyl();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    for (let count = 1; count <= 2; count++) {
      const runtime = await directRuntime({ platform: 'ios' });
      await runtime.leaseLifecycle.allocate!(revylLease('ios'));
      await vi.advanceTimersByTimeAsync(60_000);
      assert.equal(backend.calls().filter((call) => call.endsWith('/appearance')).length, count);
      await runtime.shutdown();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    assert.equal(backend.calls().length, 4);
  } finally {
    vi.useRealTimers();
  }
});

test('a session route 404 on install identifies a lost device', async () => {
  await fakeRevyl({ [`POST ${DEVICE_SESSION}/artifacts/upload-url`]: { status: 404 } });
  const runtime = await directRuntime();
  const session = runtime.getDeploymentSession(await liveDevice(runtime));
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-ended-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');
  await assert.rejects(
    deployRevylApp(session, apk, {}, new AbortController().signal),
    isProviderInstanceEndedError,
  );
});

test('the idle-clock refresh reaches Revyl through the device proxy', async () => {
  const revylBackend = await fakeRevyl();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const runtime = await directRuntime();
    await liveDevice(runtime);
    vi.advanceTimersByTime(60_000);
    for (let attempt = 0; attempt < 100 && revylBackend.seen.length < 2; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
  } finally {
    vi.useRealTimers();
  }
  assert.deepEqual(revylBackend.calls(), [
    `GET ${REVYL}${PROXY}/health`,
    `GET ${REVYL}${PROXY}/appearance`,
  ]);
});

test.each([
  { status: 401, code: 'UNAUTHORIZED', reason: 'cloud_attachment_token_rejected' },
  { status: 403, code: 'UNAUTHORIZED', reason: 'provider-auth-rejected' },
  { status: 404, code: 'SESSION_NOT_FOUND', reason: 'provider-session-gone' },
])(
  'a Revyl $status fails the action once with $reason and never shows the token',
  async ({ status, code, reason }) => {
    const revylBackend = await fakeRevyl({
      [`POST ${PROXY}/tap`]: { status, body: { detail: 'refused' } },
    });
    const runtime = await directRuntime();
    const device = await liveDevice(runtime);

    await assert.rejects(
      async () => await runtime.getInteractor(device)?.tap(100, 200),
      (error: unknown) => {
        assert.deepEqual(details(error), { code, reason });
        assert.doesNotMatch(shown(error), new RegExp(TOKEN));
        return true;
      },
    );
    // A refusal is never replayed: a 401 renews through connect, a 403 or 404 is final.
    assert.equal(revylBackend.calls().filter((call) => call.endsWith('/tap')).length, 1);
  },
);

test('the idle-clock refresh outlives the lease and stops when the token expires', async () => {
  const revylBackend = await fakeRevyl();
  // Only the refresh interval is faked; the expiry below runs on a real timer.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const runtime = await directRuntime({ expiresAt: new Date(Date.now() + 300).toISOString() });
    await liveDevice(runtime);
    await runtime.leaseLifecycle?.release?.(revylLease('android'));

    vi.advanceTimersByTime(60_000);
    await untilSeen(revylBackend.calls, '/appearance', 1);

    await new Promise((resolve) => setTimeout(resolve, 400));
    vi.advanceTimersByTime(180_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(revylBackend.calls().filter((call) => call.endsWith('/appearance')).length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('the idle-clock refresh stops after a 401 from Revyl', async () => {
  const revylBackend = await fakeRevyl({
    [`GET ${PROXY}/appearance`]: { status: 401, body: { detail: TOKEN } },
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const runtime = await directRuntime();
    await liveDevice(runtime);

    vi.advanceTimersByTime(60_000);
    await untilSeen(revylBackend.calls, '/appearance', 1);
    await vi.waitFor(() =>
      assert.deepEqual(refreshDiagnostic.mock.calls, [
        [
          {
            level: 'warn',
            phase: 'revyl.refresh_failed',
            data: { reason: 'cloud_attachment_token_rejected' },
          },
        ],
      ]),
    );
    vi.advanceTimersByTime(180_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(revylBackend.calls().filter((call) => call.endsWith('/appearance')).length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('a Revyl 409 on a direct attachment is a Revyl conflict, not a session end', async () => {
  await fakeRevyl({
    [`POST ${PROXY}/tap`]: { status: 409, body: { error: 'session_not_running' } },
  });
  const runtime = await directRuntime();
  const device = await liveDevice(runtime);

  await assert.rejects(
    async () => await runtime.getInteractor(device)?.tap(100, 200),
    (error: unknown) => details(error).reason === 'provider-conflict',
  );
});

test('a released and shut down direct runtime never asks Revyl to stop the session', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime();
  await liveDevice(runtime);

  await runtime.leaseLifecycle?.release?.(revylLease('android'));
  runtimes.splice(runtimes.indexOf(runtime), 1);
  await runtime.shutdown();

  assert.deepEqual(revylBackend.calls(), [`GET ${REVYL}${PROXY}/health`]);
});

test.each([
  {
    name: 'a refusal detail',
    status: 400,
    body: { detail: TOKEN },
    reason: 'provider-request-failed',
  },
  {
    name: 'a percent-encoded refusal detail',
    status: 400,
    body: { detail: encodeURIComponent(`${TOKEN}/`) },
    reason: 'provider-request-failed',
  },
  {
    name: 'a 200 refusal',
    status: 200,
    body: { success: false, error: `bad ${TOKEN}` },
    reason: 'provider-refused',
  },
  {
    name: 'a stray % beside an escaped token',
    status: 400,
    body: { detail: `100% failed for %72${TOKEN.slice(1)}` },
    reason: 'provider-request-failed',
  },
  {
    name: 'a double-encoded token',
    status: 400,
    body: { detail: `%2572${TOKEN.slice(1)}` },
    reason: 'provider-request-failed',
  },
  // The status decides a 401 alone, so the renewal still fires whatever its body says.
  {
    name: 'a 401 body',
    status: 401,
    body: { detail: TOKEN },
    reason: 'cloud_attachment_token_rejected',
  },
])('an error never repeats the token from $name', async ({ status, body, reason }) => {
  await fakeRevyl({ [`POST ${PROXY}/tap`]: { status, body } });
  const runtime = await directRuntime();
  const device = await liveDevice(runtime);

  await assert.rejects(
    async () => await runtime.getInteractor(device)?.tap(100, 200),
    (error: unknown) => {
      assert.equal(details(error).reason, reason);
      assert.doesNotMatch(shown(error), new RegExp(TOKEN.slice(4)));
      return true;
    },
  );
});

test.each(['..', '.', '.hidden', 'a/b'])(
  'an install id %s never builds an install status request',
  async (installId) => {
    const revylBackend = await fakeRevyl({
      [`POST ${PROXY}/install_async`]: { body: { install_id: installId, status: 'accepted' } },
    });
    const runtime = await directRuntime();
    const session = runtime.getDeploymentSession(await liveDevice(runtime));
    assert.ok(session);
    const apk = path.join(mkdtempForTestSync('revyl-direct-install-'), 'app.apk');
    fs.writeFileSync(apk, 'apk-bytes');

    await assert.rejects(
      async () => await deployRevylApp(session, apk, {}, new AbortController().signal),
      (error: unknown) => details(error).reason === 'provider-response-invalid',
    );
    assert.equal(
      revylBackend.calls().some((call) => call.includes('install_status')),
      false,
    );
  },
);

async function deployWith(respond: Record<string, Answer>) {
  await fakeRevyl(respond);
  const runtime = await directRuntime();
  const session = runtime.getDeploymentSession(await liveDevice(runtime));
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-direct-deploy-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');
  return await deployRevylApp(session, apk, {}, new AbortController().signal);
}

test('an install refusal whose status repeats the token carries no provider detail', async () => {
  await assert.rejects(
    async () =>
      await deployWith({
        [`POST ${PROXY}/install_async`]: { body: { status: `refused %72${TOKEN.slice(1)}` } },
      }),
    (error: unknown) => {
      assert.equal(details(error).reason, 'provider-refused');
      assert.equal(
        (error as { details?: Record<string, unknown> }).details?.providerDetail,
        undefined,
      );
      assert.doesNotMatch(shown(error), new RegExp(TOKEN.slice(4)));
      return true;
    },
  );
});

test('a numeric install status fails as a refusal with a fixed message', async () => {
  await assert.rejects(
    async () =>
      await deployWith({
        [`GET ${PROXY}/install_status/install-1`]: {
          body: { install_id: 'install-1', status: 17 },
        },
      }),
    (error: unknown) => {
      assert.equal(details(error).reason, 'provider-refused');
      assert.equal(
        (error as Error).message,
        'Revyl reported an install status agent-device cannot read.',
      );
      return true;
    },
  );
});

test.each([UPLOAD_DATA, ROUTER_DATA])('inspect admits the Router routes in %o', (data) => {
  assert.deepEqual(hosted.inspect(directInput({ data })), {
    target: 'mobile',
    assignment: `${REVYL}${PROXY}`,
  });
});

const withUpload = (change: Record<string, string | undefined>) => {
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...ROUTER_DATA, ...change }))
    if (value !== undefined) data[key] = value;
  return data;
};

test.each<Record<string, string>>([
  withUpload({ uploadToken: undefined }),
  withUpload({ uploadUrlEndpoint: undefined }),
  withUpload({ uploadToken: `rut_${'A'.repeat(42)}` }),
  withUpload({ uploadToken: `rut_${'A'.repeat(44)}` }),
  withUpload({ uploadToken: `rdt_${'A'.repeat(43)}` }),
  withUpload({ uploadToken: `rut_${'A'.repeat(42)}=` }),
  withUpload({ uploadUrlEndpoint: `http://api.agent-device.dev${ROUTER_UPLOAD}` }),
  withUpload({ uploadUrlEndpoint: `https://user:pass@api.agent-device.dev${ROUTER_UPLOAD}` }),
  withUpload({ uploadUrlEndpoint: `https://attacker.example${ROUTER_UPLOAD}` }),
  withUpload({ uploadUrlEndpoint: `${REVYL}${ROUTER_UPLOAD}` }),
  withUpload({ uploadUrlEndpoint: `${ROUTER}${ROUTER_UPLOAD}?x=1` }),
  withUpload({ uploadUrlEndpoint: `${ROUTER}${ROUTER_UPLOAD}#x` }),
  withUpload({
    uploadUrlEndpoint: `${ROUTER}/v1/sessions/00000000-0000-4000-8000-000000000002/revyl/upload-url`,
  }),
  withUpload({ uploadUrlEndpoint: `${ROUTER}/v1/sessions/${SESSION}/revyl/../stop` }),
  // The install endpoint comes only with the upload pair, on this session's Router routes.
  withUpload({ uploadToken: undefined, uploadUrlEndpoint: undefined }),
  withUpload({ uploadToken: undefined }),
  withUpload({ installEndpoint: `http://api.agent-device.dev${ROUTER_INSTALL}` }),
  withUpload({ installEndpoint: `https://user:pass@api.agent-device.dev${ROUTER_INSTALL}` }),
  withUpload({ installEndpoint: `https://attacker.example${ROUTER_INSTALL}` }),
  withUpload({ installEndpoint: `${REVYL}${ROUTER_INSTALL}` }),
  withUpload({ installEndpoint: `${ROUTER}${ROUTER_INSTALL}?x=1` }),
  withUpload({ installEndpoint: `${ROUTER}${ROUTER_INSTALL}#x` }),
  withUpload({ installEndpoint: `${ROUTER}${ROUTER_INSTALL}/` }),
  withUpload({ installEndpoint: `${ROUTER}/v1/sessions/${SESSION}/revyl/` }),
  withUpload({ installEndpoint: `${ROUTER}/v1/sessions/${SESSION}/revyl/%2e%2e/stop` }),
  withUpload({
    installEndpoint: `${ROUTER}/v1/sessions/00000000-0000-4000-8000-000000000002/revyl/install`,
  }),
  withUpload({ installEndpoint: `${ROUTER}/v1/sessions/${SESSION}/stop` }),
  withUpload({ installEndpoint: `${ROUTER}/v1/sessions/${SESSION}/revyl/install/x` }),
  withUpload({ installEndpoint: `${ROUTER}/v1/sessions/${SESSION}/revyl/upload-url` }),
])('inspect refuses the upload pair in %o and asks for a reconnect', (data) => {
  assert.throws(
    () => hosted.inspect(directInput({ data })),
    (error: unknown) => {
      assert.equal(details(error).reason, 'provider-attachment-invalid');
      assert.match(String((error as AppError).details?.hint), /disconnect .* connect again/);
      assert.doesNotMatch(shown(error), /rut_/);
      return true;
    },
  );
});

test('an upload endpoint sends only the upload token and the two body fields to the Router', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime({ data: UPLOAD_DATA });
  const device = await liveDevice(runtime);
  const session = runtime.getDeploymentSession(device);
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-direct-apk-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');

  await deployRevylApp(session, apk, {}, new AbortController().signal);

  assert.deepEqual(revylBackend.calls(), [
    `GET ${REVYL}${PROXY}/health`,
    `POST ${ROUTER}${ROUTER_UPLOAD}`,
    `PUT storage${UPLOAD_PATH}`,
    `POST ${REVYL}${PROXY}/install_async`,
    `GET ${REVYL}${PROXY}/install_status/install-1`,
  ]);
  const router = revylBackend.seen.filter(({ url }) => URL.parse(url)?.origin === ROUTER);
  assert.equal(router.length, 1);
  assert.equal(router[0]?.authorization, `Bearer ${UPLOAD_TOKEN}`);
  assert.equal(router[0]?.agent, undefined);
  assert.deepEqual(Object.keys(JSON.parse(router[0]?.body ?? '{}')).sort(), [
    'content_type',
    'file_size',
  ]);
  assert.deepEqual(JSON.parse(router[0]?.body ?? '{}'), {
    file_size: 'apk-bytes'.length,
    content_type: 'application/vnd.android.package-archive',
  });
  // The device credential never reaches the Router, and the upload token never reaches Revyl.
  assert.doesNotMatch(JSON.stringify(router), /rdt_/);
  const revylCalls = revylBackend.seen.filter(({ url }) => URL.parse(url)?.origin === REVYL);
  assert.doesNotMatch(JSON.stringify(revylCalls), /rut_/);
  for (const call of revylCalls) assert.equal(call.authorization, `Bearer ${TOKEN}`, call.url);
});

const ROUTER_FAILURES = [
  { status: 401, error: 'upload_token_expired', reason: 'cloud_attachment_token_rejected' },
  { status: 401, error: 'upload_token_invalid', reason: 'cloud_attachment_token_rejected' },
  { status: 401, error: 'unauthorized', reason: 'cloud_attachment_token_rejected' },
  { status: 401, error: 'upload_token_revoked', reason: 'cloud_session_ended' },
  { status: 503, error: 'vendor_unavailable', reason: 'provider-unreachable' },
  { status: 400, error: 'invalid_request', reason: 'provider-request-failed' },
  { status: 403, error: 'edge_required', reason: 'provider-request-failed' },
  { status: 413, error: 'payload_too_large', reason: 'provider-request-failed' },
  // Revyl's own answers pass through the Router and read through the Revyl status table.
  { status: 404, error: undefined, reason: 'provider-instance-ended' },
  { status: 503, error: undefined, reason: 'provider-unconfirmed' },
];

test.each(
  [ROUTER_UPLOAD, ROUTER_INSTALL].flatMap((route) =>
    ROUTER_FAILURES.map((failure) => ({ route, ...failure })),
  ),
)(
  'a Router answer $status $error on $route fails with $reason',
  async ({ route, status, error, reason }) => {
    const revylBackend = await fakeRevyl({
      [`POST ${route}`]: {
        status,
        body: error === undefined ? { detail: `refused ${UPLOAD_TOKEN}` } : { error },
      },
    });
    const runtime = await directRuntime({ data: ROUTER_DATA });
    const device = await liveDevice(runtime);
    const session = runtime.getDeploymentSession(device);
    assert.ok(session);
    const apk = path.join(mkdtempForTestSync('revyl-direct-apk-'), 'app.apk');
    fs.writeFileSync(apk, 'apk-bytes');

    await assert.rejects(
      async () => await deployRevylApp(session, apk, {}, new AbortController().signal),
      (failure: unknown) => {
        assert.equal(details(failure).reason, reason);
        assert.doesNotMatch(shown(failure), /rut_|rdt_/);
        if (error === 'vendor_unavailable') {
          // Only an install request may have landed; an upload URL request installs nothing.
          const hint = String((failure as AppError).details?.hint);
          if (route === ROUTER_INSTALL) assert.match(hint, /app installed/);
          else assert.doesNotMatch(hint, /app installed/);
          assert.match((failure as AppError).message, /^DeviceRouter /);
        }
        return true;
      },
    );
    // No retry: the Router is asked once, and nothing follows the refusal.
    assert.deepEqual(
      revylBackend.calls(),
      route === ROUTER_UPLOAD
        ? [`GET ${REVYL}${PROXY}/health`, `POST ${ROUTER}${ROUTER_UPLOAD}`]
        : [
            `GET ${REVYL}${PROXY}/health`,
            `POST ${ROUTER}${ROUTER_UPLOAD}`,
            `PUT storage${UPLOAD_PATH}`,
            `POST ${ROUTER}${ROUTER_INSTALL}`,
          ],
    );
  },
);

test('an install endpoint sends the install body with only the upload token to the Router', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime({ data: ROUTER_DATA });
  const device = await liveDevice(runtime);
  const session = runtime.getDeploymentSession(device);
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-direct-apk-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');

  await deployRevylApp(session, apk, {}, new AbortController().signal);

  assert.deepEqual(revylBackend.calls(), [
    `GET ${REVYL}${PROXY}/health`,
    `POST ${ROUTER}${ROUTER_UPLOAD}`,
    `PUT storage${UPLOAD_PATH}`,
    `POST ${ROUTER}${ROUTER_INSTALL}`,
    // Status polling stays on the device proxy with the device credential.
    `GET ${REVYL}${PROXY}/install_status/install-1`,
  ]);
  const install = revylBackend.seen.find(({ url }) => url === `${ROUTER}${ROUTER_INSTALL}`);
  assert.equal(install?.authorization, `Bearer ${UPLOAD_TOKEN}`);
  assert.equal(install?.agent, undefined);
  assert.deepEqual(JSON.parse(install?.body ?? '{}'), {
    app_url: 'https://storage.test/build',
    platform: 'android',
  });
  // The device credential never reaches the Router, and the upload token never reaches Revyl.
  const router = revylBackend.seen.filter(({ url }) => URL.parse(url)?.origin === ROUTER);
  assert.doesNotMatch(JSON.stringify(router), /rdt_/);
  const revylCalls = revylBackend.seen.filter(({ url }) => URL.parse(url)?.origin === REVYL);
  assert.doesNotMatch(JSON.stringify(revylCalls), /rut_/);
  for (const call of revylCalls) assert.equal(call.authorization, `Bearer ${TOKEN}`, call.url);
});

test('a Router route that never answers names DeviceRouter, not Revyl', async () => {
  const revylBackend = await fakeRevyl();
  const runtime = await directRuntime({ data: ROUTER_DATA });
  const device = await liveDevice(runtime);
  const session = runtime.getDeploymentSession(device);
  assert.ok(session);
  const answered = vi.mocked(globalThis.fetch).getMockImplementation();
  assert.ok(answered);
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (new URL(String(input)).origin === ROUTER) throw new TypeError('fetch failed');
    return await answered(input, init);
  });
  const apk = path.join(mkdtempForTestSync('revyl-direct-apk-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');

  await assert.rejects(
    async () => await deployRevylApp(session, apk, {}, new AbortController().signal),
    (failure: unknown) => {
      assert.equal(details(failure).reason, 'provider-unreachable');
      assert.match((failure as AppError).message, /^DeviceRouter did not answer POST /);
      return true;
    },
  );
  assert.deepEqual(revylBackend.calls(), [`GET ${REVYL}${PROXY}/health`]);
});
