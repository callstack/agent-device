import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import { revylLease } from './revyl-backend.fixtures.ts';
import revyl from './index.ts';
import type { RevylRuntime } from './runtime.ts';
import { deployRevylApp } from './deployment.ts';
import { routeStorageTo } from './upload-storage.fixtures.ts';

const SESSION = '00000000-0000-4000-8000-000000000001';
const ROUTE = `/v1/sessions/${SESSION}/revyl`;
const UPLOAD_PATH = '/storage/put';

type Answer = { status?: number; body?: unknown };
type Seen = { method: string; path: string; authorization: string | undefined };

const servers: http.Server[] = [];

/** The typed fields of a refusal: its code, reason and hint. */
function refusal(error: unknown): { code?: string; reason?: unknown; hint?: unknown } {
  const typed = error as { code?: string; details?: { reason?: unknown; hint?: unknown } };
  return { code: typed.code, reason: typed.details?.reason, hint: typed.details?.hint };
}

/** Every runtime a test bound, shut down after it even when an assertion failed. */
const runtimes: RevylRuntime[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runtimes.splice(0).map(async (runtime) => await runtime.shutdown()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** A stand-in for a booked session's route: it answers only that route's actions. */
async function fakeRoute(respond: Record<string, Answer | (() => Answer)> = {}) {
  const seen: Seen[] = [];
  let origin = '';
  const answers: Record<string, Answer | (() => Answer)> = {
    [`GET ${ROUTE}/health`]: {
      body: { device_connected: true, screen_width: 1080, screen_height: 2400 },
    },
    [`POST ${ROUTE}/tap`]: { body: { success: true } },
    [`GET ${ROUTE}/appearance`]: { body: { success: true, appearance: 'light' } },
    [`POST ${ROUTE}/artifacts/upload-url`]: () => ({
      body: {
        upload_url: `https://storage.test${UPLOAD_PATH}`,
        download_url: 'https://storage.test/build',
      },
    }),
    [`PUT ${UPLOAD_PATH}`]: { body: {} },
    [`POST ${ROUTE}/install_async`]: { body: { install_id: 'install-1', status: 'accepted' } },
    [`GET ${ROUTE}/install_status/install-1`]: {
      body: {
        install_id: 'install-1',
        status: 'completed',
        result: { success: true, package_name: 'com.example.app' },
      },
    },
    ...respond,
  };
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const key = `${request.method} ${request.url}`;
      seen.push({
        method: request.method ?? '',
        path: request.url ?? '',
        authorization: request.headers.authorization,
      });
      const entry = answers[key];
      const answer = typeof entry === 'function' ? entry() : (entry ?? { status: 404 });
      response.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body ?? { error: 'not_found' }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, seen, paths: () => seen.map((entry) => `${entry.method} ${entry.path}`) };
}

const TOKEN = 'booked-session-token';

const hosted = (() => {
  const [contribution] = revyl().contributes;
  if (contribution?.kind !== 'provider' || !contribution.hostedAttachment)
    throw new Error('Revyl declares hostedAttachment');
  return contribution.hostedAttachment;
})();

function pluginHost(env: Record<string, string | undefined> = {}): ProviderPluginHost {
  return { env, clientVersion: '0.0.0-test' } as unknown as ProviderPluginHost;
}

function attachmentInput(origin: string, change: Partial<AttachmentInput> = {}): AttachmentInput {
  return {
    sessionId: SESSION,
    platform: 'android',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    token: TOKEN,
    proxyBaseUrl: `${origin}${ROUTE}`,
    data: {},
    ...change,
  };
}

/** The runtime core binds for a booked session, with no Revyl key in sight. */
async function attachedRuntime(
  origin: string,
  change: Partial<AttachmentInput> = {},
  env: Record<string, string | undefined> = {},
) {
  const { runtime } = await hosted.bind(pluginHost(env), attachmentInput(origin, change));
  runtimes.push(runtime as RevylRuntime);
  return { runtime: runtime as RevylRuntime };
}

/** Waits, in real time, until the route has seen `count` requests for `path`. */
async function untilSeen(route: { paths(): string[] }, path: string, count: number) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (route.paths().filter((entry) => entry === path).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Expected ${count} requests for ${path}.`);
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

test('inspect names the booked route as the assignment', () => {
  const input = attachmentInput('https://service.example');
  assert.deepEqual(hosted.inspect(input), {
    target: 'mobile',
    assignment: `https://service.example${ROUTE}`,
  });
});

test.each([
  { proxyBaseUrl: undefined },
  {
    proxyBaseUrl: 'https://service.example/v1/sessions/00000000-0000-4000-8000-000000000002/revyl',
  },
  { proxyBaseUrl: `https://service.example/v1/sessions/${SESSION}/limrun` },
  { data: { apiUrl: 'https://elsewhere.example' } },
  { proxyBaseUrl: `https://user:pass@service.example${ROUTE}` },
  { proxyBaseUrl: `https://service.example${ROUTE}?token=x` },
  { proxyBaseUrl: `https://service.example${ROUTE}#x` },
  { sessionId: 'a b', proxyBaseUrl: 'https://service.example/v1/sessions/a%20b/revyl' },
  { platform: 'tvos' as never },
])('inspect refuses %o', (change) => {
  assert.throws(() => hosted.inspect(attachmentInput('https://service.example', change)));
});

test('bind refuses an expired token with the shared reason', async () => {
  await assert.rejects(
    async () =>
      await attachedRuntime('https://service.example', {
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      }),
    (error: unknown) => refusal(error).reason === 'cloud_attachment_token_rejected',
  );
});

test('a bound lease sends only device actions to the route, with the session token', async () => {
  const route = await fakeRoute();
  // An ambient Revyl key never applies to a booked session.
  const { runtime } = await attachedRuntime(route.origin, {}, { REVYL_API_KEY: 'own-account-key' });

  const device = await liveDevice(runtime);
  await runtime.getInteractor(device)?.tap(100, 200);
  const client = runtime.getDeploymentSession(device)?.client;
  await runtime.leaseLifecycle?.release?.(revylLease('android'));

  assert.equal(device.name, `Revyl android ${SESSION}`);
  assert.deepEqual(route.paths(), [`GET ${ROUTE}/health`, `POST ${ROUTE}/tap`]);
  assert.deepEqual(
    route.seen.map((entry) => entry.authorization),
    [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`],
  );
  // The bound client has no call that starts, stops or authenticates a session.
  for (const rental of [
    'startDevice',
    'getWorkerConnection',
    'stopDeviceSession',
    'verifyCredentials',
  ])
    assert.equal(rental in (client ?? {}), false, rental);
});

test('the idle-clock refresh outlives the lease and stops when the token expires', async () => {
  const route = await fakeRoute();
  // Only the refresh interval is faked; the expiry below runs on a real timer.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const { runtime } = await attachedRuntime(route.origin, {
      expiresAt: new Date(Date.now() + 300).toISOString(),
    });
    await liveDevice(runtime);
    await runtime.leaseLifecycle?.release?.(revylLease('android'));

    vi.advanceTimersByTime(60_000);
    await untilSeen(route, `GET ${ROUTE}/appearance`, 1);

    await new Promise((resolve) => setTimeout(resolve, 400));
    vi.advanceTimersByTime(180_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(route.paths().filter((entry) => entry.endsWith('/appearance')).length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test("an install uploads through the route's upload URL", async () => {
  const route = await fakeRoute();
  routeStorageTo(route.origin);
  const { runtime } = await attachedRuntime(route.origin);
  const device = await liveDevice(runtime);
  const session = runtime.getDeploymentSession(device);
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-attached-apk-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');

  const result = await deployRevylApp(session, apk, {}, new AbortController().signal);

  assert.deepEqual(result, { packageName: 'com.example.app', launchTarget: 'com.example.app' });
  assert.deepEqual(route.paths().slice(1), [
    `POST ${ROUTE}/artifacts/upload-url`,
    `PUT ${UPLOAD_PATH}`,
    `POST ${ROUTE}/install_async`,
    `GET ${ROUTE}/install_status/install-1`,
  ]);
  // The presigned URL carries its own authorization; the session token stays on the route.
  assert.equal(route.seen[2]?.authorization, undefined);
});

test.each([
  {
    status: 401,
    body: { error: 'unauthorized' },
    code: 'UNAUTHORIZED',
    reason: 'cloud_attachment_token_rejected',
  },
  {
    status: 409,
    body: { error: 'session_not_running', state: 'settled' },
    code: 'SESSION_NOT_FOUND',
    reason: 'cloud_session_ended',
  },
  {
    status: 413,
    body: { error: 'payload_too_large' },
    code: 'INVALID_ARGS',
    reason: 'provider-request-too-large',
  },
  {
    status: 409,
    body: { detail: 'worker busy' },
    code: 'COMMAND_FAILED',
    reason: 'provider-conflict',
    // Revyl's own conflict carries no hint of the route's.
    hinted: false,
  },
])(
  'a route answer of $status $body fails the action with $reason',
  async ({ status, body, code, reason, hinted = true }) => {
    const route = await fakeRoute({ [`POST ${ROUTE}/tap`]: { status, body } });
    const { runtime } = await attachedRuntime(route.origin);
    const device = await liveDevice(runtime);

    await assert.rejects(
      async () => await runtime.getInteractor(device)?.tap(100, 200),
      (error: unknown) => {
        const failure = refusal(error);
        return (
          failure.code === code &&
          failure.reason === reason &&
          (typeof failure.hint === 'string') === hinted
        );
      },
    );
  },
);

test('a second lease cannot take a session another lease holds', async () => {
  const route = await fakeRoute();
  const { runtime } = await attachedRuntime(route.origin);
  await liveDevice(runtime);

  await assert.rejects(
    async () => await runtime.leaseLifecycle?.allocate?.(revylLease('android', 'lease-2')),
    (error: unknown) => refusal(error).code === 'DEVICE_IN_USE',
  );
  assert.deepEqual(route.paths(), [`GET ${ROUTE}/health`]);
});

test.each([`http://service.example${ROUTE}`])('bind refuses the route %s', async (proxyBaseUrl) => {
  await assert.rejects(
    async () => await attachedRuntime('', { proxyBaseUrl }),
    (error: unknown) => refusal(error).reason === 'invalid_provider_url',
  );
});

test('two leases that start at once cannot both take the session', async () => {
  const route = await fakeRoute();
  const { runtime } = await attachedRuntime(route.origin);

  const outcomes = await Promise.allSettled([
    runtime.leaseLifecycle?.allocate?.(revylLease('android', 'lease-1')),
    runtime.leaseLifecycle?.allocate?.(revylLease('android', 'lease-2')),
  ]);

  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const refused = outcomes.find((outcome) => outcome.status === 'rejected');
  assert.equal(refusal(refused?.reason).code, 'DEVICE_IN_USE');
});

test('a session whose device is not connected is not bound', async () => {
  const route = await fakeRoute({ [`GET ${ROUTE}/health`]: { body: { device_connected: false } } });
  const { runtime } = await attachedRuntime(route.origin);

  await assert.rejects(
    async () => await runtime.leaseLifecycle?.allocate?.(revylLease('android')),
    (error: unknown) => refusal(error).reason === 'provider-not-ready',
  );
});

test.each([
  { status: 409, body: { error: 'session_not_running' } },
  { status: 401, body: { error: 'unauthorized' } },
])('the idle-clock refresh stops after a $status from the route', async (answer) => {
  const route = await fakeRoute({ [`GET ${ROUTE}/appearance`]: answer });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const { runtime } = await attachedRuntime(route.origin);
    await liveDevice(runtime);

    vi.advanceTimersByTime(60_000);
    await untilSeen(route, `GET ${ROUTE}/appearance`, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.advanceTimersByTime(180_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(route.paths().filter((entry) => entry.endsWith('/appearance')).length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('an install on the service route keeps an opaque install id, encoded', async () => {
  const route = await fakeRoute({
    [`POST ${ROUTE}/install_async`]: { body: { install_id: 'job:42', status: 'accepted' } },
    [`GET ${ROUTE}/install_status/job%3A42`]: {
      body: { install_id: 'job:42', status: 'completed', result: { success: true } },
    },
  });
  routeStorageTo(route.origin);
  const { runtime } = await attachedRuntime(route.origin);
  const session = runtime.getDeploymentSession(await liveDevice(runtime));
  assert.ok(session);
  const apk = path.join(mkdtempForTestSync('revyl-attached-opaque-'), 'app.apk');
  fs.writeFileSync(apk, 'apk-bytes');

  await deployRevylApp(session, apk, {}, new AbortController().signal);

  assert.ok(route.paths().includes(`GET ${ROUTE}/install_status/job%3A42`));
});
