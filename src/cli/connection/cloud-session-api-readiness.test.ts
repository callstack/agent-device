import { afterEach, expect, test, vi } from 'vitest';
import { HOSTED_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';
import { createCloudSession } from './cloud-session-api.ts';
import { postCloudReadinessReceipt } from './cloud-readiness-receipt.ts';
import { cloudReceiptDevice } from './cloud-session-labels.ts';

const testBudget = () => startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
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

test('a create offers no readiness negotiation header', async () => {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json(response, { status: 201 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await createCloudSession(access, request, attempt, testBudget());
  expect(Object.keys(fetchMock.mock.calls[0]![1].headers as object)).not.toContain(
    'Readiness-Protocol',
  );
});

test('a cancelled create stops retrying and reports connect_cancelled', async () => {
  const interrupt = new AbortController();
  const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
    interrupt.abort();
    init.signal?.throwIfAborted();
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const budget = startConnectBudget({
    totalMs: HOSTED_CONNECT_BUDGET_MS,
    cancel: interrupt.signal,
  });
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

test('a create response lost in transit is replayed under the same key', async () => {
  vi.useFakeTimers();
  const keys: Array<string | null> = [];
  const fetchMock = vi.fn((_url: URL, init: RequestInit) => {
    // Allocation progress polls while the create waits; it reports nothing here.
    if (init.method !== 'POST') return Promise.resolve(new Response(null, { status: 404 }));
    keys.push(new Headers(init.headers).get('Idempotency-Key'));
    if (keys.length === 1) {
      // The first response never arrives; only the per-request cap ends the wait.
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
      );
    }
    return Promise.resolve(Response.json(response, { status: 201 }));
  });
  vi.stubGlobal('fetch', fetchMock);
  const budget = testBudget();
  const created = createCloudSession(access, request, attempt, budget);
  await vi.advanceTimersByTimeAsync(125_000 + 2_000);
  await expect(created).resolves.toMatchObject({ binding: { id: response.id } });
  expect(keys).toEqual(['cloud-key', 'cloud-key']);
  budget.dispose();
  vi.useRealTimers();
});

test('a receipt device keeps only known values, each cut to 100 characters', () => {
  expect(cloudReceiptDevice({ model: ' iPhone 16 ', osVersion: '' })).toEqual({
    model: 'iPhone 16',
  });
  expect(cloudReceiptDevice({ model: undefined, osVersion: 3 })).toBeUndefined();
  const long = cloudReceiptDevice({ model: 'm'.repeat(150), osVersion: `${'v'.repeat(99)}😀` });
  expect(long?.model).toHaveLength(100);
  expect(long?.osVersion).toBe('v'.repeat(99));
});

test('a receipt device value cut at whitespace is trimmed and stays stable', () => {
  const device = cloudReceiptDevice({ model: `${'A'.repeat(99)} B` });
  expect(device).toEqual({ model: 'A'.repeat(99) });
  expect(cloudReceiptDevice(device!)).toEqual(device);
});

test('a receipt device leaves out a value that is only a lone surrogate', () => {
  expect(cloudReceiptDevice({ model: '\uD800' })).toBeUndefined();
  expect(cloudReceiptDevice({ model: 'Pixel\uDC00 9', osVersion: '\uD83D' })).toEqual({
    model: 'Pixel 9',
  });
});

test('a receipt device carries no control characters or escape sequences', () => {
  expect(
    cloudReceiptDevice({
      model: 'Pixel\nReady: verified',
      osVersion: '\u001b[31m16\u001b[0m\u001b]8;;https://example.test\u0007\u009b2J',
    }),
  ).toEqual({ model: 'Pixel Ready: verified', osVersion: '16' });
});

test('a create carries the session name only as a safe label, and keeps the same key', async () => {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json(response, { status: 201 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await createCloudSession(access, request, { ...attempt, sessionName: 'qa.run-1' }, testBudget());
  await createCloudSession(access, request, { ...attempt, sessionName: 'qa run/1' }, testBudget());
  const sent = fetchMock.mock.calls.map(([, init]) => ({
    key: new Headers(init.headers).get('Idempotency-Key'),
    body: JSON.parse(String(init.body)),
  }));
  expect(sent[0]).toEqual({ key: 'cloud-key', body: { ...request, sessionName: 'qa.run-1' } });
  expect(sent[1]).toEqual({ key: 'cloud-key', body: request });
});

test('a receipt device refused with 422 falls back to the time alone, and keeps it when that fails', async () => {
  const device = { model: 'Pixel 9' };
  const statuses = [422, 503, 422, 400];
  const fetchMock = vi.fn(
    async (_url: URL, _init: RequestInit) => new Response(null, { status: statuses.shift() }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await expect(
    postCloudReadinessReceipt(access, response.id, 'cloud-key', 10, device),
  ).resolves.toBe('unconfirmed');
  await expect(
    postCloudReadinessReceipt(access, response.id, 'cloud-key', 10, device),
  ).resolves.toBe('rejected');
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { elapsedMs: 10, device },
    { elapsedMs: 10 },
    { elapsedMs: 10, device },
    { elapsedMs: 10 },
  ]);
});

test.each([429, 408])(
  'a %i on the receipt retry without the device keeps the receipt for later',
  async (status) => {
    const statuses = [422, status];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: statuses.shift() })),
    );
    const refused = vi.fn(async () => undefined);
    await expect(
      postCloudReadinessReceipt(
        access,
        response.id,
        'cloud-key',
        10,
        { model: 'Pixel 9' },
        refused,
      ),
    ).resolves.toBe('unconfirmed');
    expect(refused).toHaveBeenCalledOnce();
  },
);
