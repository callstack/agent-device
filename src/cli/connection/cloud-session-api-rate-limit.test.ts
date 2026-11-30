import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { HOSTED_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';
import { createCloudSession } from './cloud-session-api.ts';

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

let stderr: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rateLimited = (retryAfter?: string) =>
  Response.json(
    { error: 'rate_limited' },
    { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } },
  );

// Progress reads are GETs; only creates take a scripted answer.
function stubCreates(answer: (create: number) => Response) {
  const keys: Array<string | null> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: URL, init: RequestInit) => {
      if (init.method !== 'POST') return new Response(null, { status: 404 });
      keys.push(new Headers(init.headers).get('Idempotency-Key'));
      return answer(keys.length);
    }),
  );
  return keys;
}

test.each([
  ['a Retry-After in seconds', '30', 30_000],
  ['a Retry-After shorter than the interval', '1', 2_000],
  ['no Retry-After', undefined, 2_000],
  ['an HTTP date', 'Mon, 30 Nov 2026 12:00:00 GMT', 2_000],
  ['a fractional value', '30.5', 2_000],
  ['a negative value', '-30', 2_000],
])('replays a rate limited create after %s', async (_case, retryAfter, waitMs) => {
  const keys = stubCreates((create) =>
    create === 1 ? rateLimited(retryAfter) : Response.json(response, { status: 201 }),
  );
  const budget = startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
  const created = createCloudSession(access, request, attempt, budget);
  await vi.advanceTimersByTimeAsync(waitMs - 1);
  expect(keys).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(created).resolves.toMatchObject({ binding: { id: response.id } });
  expect(keys).toEqual(['cloud-key', 'cloud-key']);
  expect(stderr.filter((line) => line.includes('rate limit'))).toEqual([
    'connect cloud: waiting on rate limit, 0s elapsed\n',
  ]);
  budget.dispose();
});

test('reports one progress line for consecutive rate limits', async () => {
  const keys = stubCreates((create) =>
    create < 4 ? rateLimited() : Response.json(response, { status: 201 }),
  );
  const budget = startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
  const created = createCloudSession(access, request, attempt, budget);
  await vi.advanceTimersByTimeAsync(6_000);
  await created;
  expect(keys).toHaveLength(4);
  expect(stderr.filter((line) => line.includes('rate limit'))).toHaveLength(1);
  budget.dispose();
});

test.each([
  { retryAfter: '600', totalMs: 10_000, creates: 1, tryAgain: 590 },
  { retryAfter: '10', totalMs: 10_000, creates: 1, tryAgain: 2 },
  { retryAfter: undefined, totalMs: 5_000, creates: 3, tryAgain: 2 },
])(
  'fails as rate limited when the budget ends during the wait (%j)',
  async ({ retryAfter, totalMs, creates, tryAgain }) => {
    const keys = stubCreates(() => rateLimited(retryAfter));
    const budget = startConnectBudget({ totalMs });
    const refused = expect(
      createCloudSession(access, request, attempt, budget),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      message: `The cloud service is rate limiting session starts. Try again in ${tryAgain} s.`,
      details: { status: 429, reason: 'rate_limited' },
    });
    await vi.advanceTimersByTimeAsync(totalMs);
    await refused;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(keys).toHaveLength(creates);
  },
);

test('an interrupt during a rate limit wait reports connect_cancelled', async () => {
  const keys = stubCreates(() => rateLimited('600'));
  const interrupt = new AbortController();
  const budget = startConnectBudget({ totalMs: 10_000, cancel: interrupt.signal });
  const refused = expect(
    createCloudSession(access, request, attempt, budget),
  ).rejects.toMatchObject({ details: { reason: 'connect_cancelled', stage: 'allocation' } });
  await vi.advanceTimersByTimeAsync(1_000);
  interrupt.abort();
  await refused;
  expect(keys).toHaveLength(1);
});

test('keeps a 429 without a body final', async () => {
  const keys = stubCreates(
    () => new Response(null, { status: 429, headers: { 'Retry-After': '1' } }),
  );
  const budget = startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
  await expect(createCloudSession(access, request, attempt, budget)).rejects.toMatchObject({
    message: 'Cloud session API could not create a session.',
    details: { status: 429 },
  });
  expect(keys).toHaveLength(1);
  budget.dispose();
});
