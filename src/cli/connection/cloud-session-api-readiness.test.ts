import { afterEach, expect, test, vi } from 'vitest';
import { PAID_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';
import { createCloudSession, postCloudReadinessReceipt } from './cloud-session-api.ts';

const testBudget = () => startConnectBudget({ totalMs: PAID_CONNECT_BUDGET_MS });
const access = { cloudBaseUrl: 'https://cloud.example', accessToken: 'test-cloud-key' };
const request = {
  platform: 'android',
  vendor: 'provider-a',
  accepts: ['agent-device-daemon'],
  maxMinutes: 15,
} as const;
const attempt = { key: 'cloud-key', observeId: () => undefined };
const response = {
  id: '00000000-0000-4000-8000-000000000001',
  platform: 'android',
  vendor: 'provider-a',
  transport: 'agent-device-daemon',
  deadlineAt: '2026-11-19T15:00:00Z',
  attach: {
    kind: 'agent-device-daemon',
    daemonBaseUrl: 'https://instance.example',
    daemonAuthToken: 'instance-token',
  },
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([
  { route: 'plain', request, path: '/v1/sessions' },
  {
    route: 'bounded',
    request: { ...request, maxUsdMicros: '1000000' },
    path: '/v1/sessions/bounded',
  },
  {
    route: 'preloaded',
    request: { ...request, app: { url: 'https://cdn.example/app.apk' } },
    path: '/v1/sessions/preloaded',
  },
])('offers Readiness-Protocol 1 on the $route create route', async ({ request: body, path }) => {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json(response, { status: 201 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await createCloudSession(access, body, attempt, testBudget());
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url.pathname).toBe(path);
  expect(init.headers).toMatchObject({ 'Readiness-Protocol': '1' });
});

test.each([
  { header: '1', readiness: 1 },
  { header: undefined, readiness: undefined },
  { header: '2', readiness: undefined },
])('reads the readiness acknowledgement $header from the create response', async (row) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(response, {
        status: 201,
        headers: row.header ? { 'Readiness-Protocol': row.header } : {},
      }),
    ),
  );
  const session = await createCloudSession(access, request, attempt, testBudget());
  expect(session.readiness).toBe(row.readiness);
});

test('a cancelled create stops retrying and reports connect_cancelled', async () => {
  const interrupt = new AbortController();
  const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
    interrupt.abort();
    init.signal?.throwIfAborted();
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const budget = startConnectBudget({ totalMs: PAID_CONNECT_BUDGET_MS, cancel: interrupt.signal });
  await expect(createCloudSession(access, request, attempt, budget)).rejects.toMatchObject({
    details: { reason: 'connect_cancelled', stage: 'allocation' },
  });
  expect(fetchMock).toHaveBeenCalledOnce();
});

test('sends one readiness receipt with the create key and the measured interval', async () => {
  const fetchMock = vi.fn(
    async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await expect(postCloudReadinessReceipt(access, response.id, 'cloud-key', 3472)).resolves.toBe(
    'accepted',
  );
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url.href).toBe(`https://cloud.example/v1/sessions/${response.id}/readiness`);
  expect(init.method).toBe('POST');
  expect(init.headers).toMatchObject({
    authorization: 'Bearer test-cloud-key',
    'Idempotency-Key': 'cloud-key',
  });
  expect(JSON.parse(String(init.body))).toEqual({ elapsedMs: 3472 });
});

test.each([
  { status: 404, outcome: 'rejected' },
  { status: 409, outcome: 'rejected' },
  { status: 422, outcome: 'rejected' },
  { status: 401, outcome: 'unconfirmed' },
  { status: 503, outcome: 'unconfirmed' },
])('a receipt answered with $status is $outcome', async ({ status, outcome }) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status })),
  );
  await expect(postCloudReadinessReceipt(access, response.id, 'cloud-key', null)).resolves.toBe(
    outcome,
  );
});

test('a receipt that cannot reach the hosted broker stays unconfirmed', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
  await expect(postCloudReadinessReceipt(access, response.id, 'cloud-key', 10)).resolves.toBe(
    'unconfirmed',
  );
});
