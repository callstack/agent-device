import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { HOSTED_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';
import { createCloudSession, isDefinitiveCloudCreateRejection } from './cloud-session-api.ts';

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
  expect(stderr).toEqual(['connect cloud: waiting on rate limit, 0s elapsed\n']);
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
  expect(stderr).toEqual(['connect cloud: waiting on rate limit, 0s elapsed\n']);
  budget.dispose();
});

const refusal = (tryAgain: string) => ({
  code: 'COMMAND_FAILED',
  message: `The cloud service is rate limiting session starts. Try again in ${tryAgain} s.`,
  details: { status: 429, reason: 'rate_limited', stage: 'allocation' },
});

test.each([
  { retryAfter: '600', totalMs: 10_000, tryAgain: '600' },
  { retryAfter: '10', totalMs: 10_000, tryAgain: '10' },
  { retryAfter: undefined, totalMs: 1_500, tryAgain: '2' },
  { retryAfter: '2147483647', totalMs: HOSTED_CONNECT_BUDGET_MS, tryAgain: '2147483647' },
  {
    retryAfter: '123456789012345678901234567890',
    totalMs: HOSTED_CONNECT_BUDGET_MS,
    tryAgain: '123456789012345678901234567890',
  },
])(
  'fails at once when the rate limit outlasts the budget (%j)',
  async ({ retryAfter, totalMs, tryAgain }) => {
    const keys = stubCreates(() => rateLimited(retryAfter));
    const budget = startConnectBudget({ totalMs });
    // No timer advances before the rejection.
    await expect(createCloudSession(access, request, attempt, budget)).rejects.toMatchObject(
      refusal(tryAgain),
    );
    await vi.advanceTimersByTimeAsync(600_000);
    expect(keys).toHaveLength(1);
    expect(stderr).toEqual([]);
    budget.dispose();
  },
);

test('fails as rate limited when repeated waits use up the budget', async () => {
  const keys = stubCreates(() => rateLimited());
  const budget = startConnectBudget({ totalMs: 5_000 });
  const refused = expect(
    createCloudSession(access, request, attempt, budget),
  ).rejects.toMatchObject(refusal('2'));
  await vi.advanceTimersByTimeAsync(4_000);
  await refused;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(keys).toHaveLength(3);
  budget.dispose();
});

test('polls allocation progress again once a replayed create is in flight', async () => {
  let creates = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: URL, init: RequestInit) => {
      if (init.method !== 'POST') return new Response(null, { status: 404 });
      creates += 1;
      if (creates === 1) return rateLimited('30');
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return Response.json(response, { status: 201 });
    }),
  );
  const budget = startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
  const created = createCloudSession(access, request, attempt, budget);
  await vi.advanceTimersByTimeAsync(36_000);
  await created;
  expect(stderr).toEqual([
    'connect cloud: waiting on rate limit, 0s elapsed\n',
    'connect cloud: allocating, 35s elapsed\n',
  ]);
  budget.dispose();
});

test('an interrupt during a rate limit wait reports connect_cancelled', async () => {
  const keys = stubCreates(() => rateLimited('60'));
  const interrupt = new AbortController();
  const budget = startConnectBudget({
    totalMs: HOSTED_CONNECT_BUDGET_MS,
    cancel: interrupt.signal,
  });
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

async function createRefused(status: number, body: unknown, headers?: HeadersInit) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status, headers })),
  );
  const rejection: unknown = await createCloudSession(
    access,
    request,
    attempt,
    startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS }),
  ).catch((error: unknown) => error);
  return rejection as { code: string; message: string; details: Record<string, unknown> };
}

test('403 setup_required shows the server message and a setup link, not an auth failure', async () => {
  const setupUrl = 'https://cloud.example/app/settings';
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'Finish billing account setup before you can start a session.',
    setupUrl,
  });
  expect(isDefinitiveCloudCreateRejection(error)).toBe(true);
  expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(error.message).toBe('Finish billing account setup before you can start a session.');
  expect(error.details).toEqual({
    status: 403,
    reason: 'setup_required',
    hint: `Finish setup, then run the command again:\n${setupUrl}`,
    setupUrl,
  });
  expect(JSON.stringify(error.details)).not.toMatch(/daemon|metadata/i);
});

test('a setup_required message that carries the access token is an invalid session answer', async () => {
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'oops test-cloud-key',
  });
  expect(error.details.reason).toBe('cloud_session_invalid');
  expect(JSON.stringify(error)).not.toContain('test-cloud-key');
});

test('403 setup_required for a team member has no link', async () => {
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'Your team owner needs to finish setup before you can start a session.',
  });
  expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(error.message).toBe(
    'Your team owner needs to finish setup before you can start a session.',
  );
  expect(error.details).toEqual({
    status: 403,
    reason: 'setup_required',
    hint: 'Ask the team owner to finish setup, then run the command again.',
  });
});

test.each([
  'javascript:alert(1)',
  'ftp://cloud.example/setup',
  'https://cloud.example/app/settings\u001b[31m',
  'https://cloud.example/app/set tings',
  'https://user:pass@cloud.example/app/settings',
  'https://cloud.example/elsewhere',
  'http://cloud.example/app/settings',
  'https://other.example/app/settings',
  'https://cloud.example.test/app/settings',
])('drops the unsafe setupUrl %j', async (setupUrl) => {
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'Finish setup.',
    setupUrl,
  });
  expect(error.details).toEqual({
    status: 403,
    reason: 'setup_required',
    hint: 'Ask the team owner to finish setup, then run the command again.',
  });
});

test('replaces a setup_required message that carries control characters', async () => {
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'bad\u001b[2Jmessage',
  });
  expect(error.message).toBe('Finish the cloud account setup before you can start a session.');
});

test('a 403 without the setup marker stays an authentication error', async () => {
  const error = await createRefused(403, { error: 'forbidden' });
  expect(error.code).toBe('UNAUTHORIZED');
});

test('402 insufficient_balance names the balance and keeps an in-origin top-up link', async () => {
  const error = await createRefused(402, {
    error: 'insufficient_balance',
    topUpUrl: 'https://cloud.example/app/billing',
  });
  expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(error.message).toContain('balance is too low');
  expect(error.details.hint).toBe(
    'Top up the balance, then run the command again:\nhttps://cloud.example/app/billing',
  );
});

test('429 concurrency_limit says to disconnect a session and is not a retry', async () => {
  const error = await createRefused(429, { error: 'concurrency_limit' }, { 'retry-after': '1' });
  expect(error.message).toContain('maximum number of cloud sessions');
  expect(error.details).toEqual({ status: 429, reason: 'concurrency_limit' });
});

test('a 422 without a known reason surfaces the server message and hint', async () => {
  const error = await createRefused(422, {
    message: 'The offering is paused for maintenance.',
    hint: 'Pick another vendor.',
  });
  expect(error.message).toBe(
    'Cloud session API could not create a session: The offering is paused for maintenance.',
  );
  expect(error.details).toEqual({ status: 422, hint: 'Pick another vendor.' });
});

test('a 422 without a message falls back to its detail, and without either keeps the generic text', async () => {
  const detailed = await createRefused(422, { error: 'offer_paused', detail: 'Paused.' });
  expect(detailed.message).toBe('Cloud session API could not create a session: Paused.');
  const bare = await createRefused(422, {});
  expect(bare.message).toBe('Cloud session API could not create a session.');
  expect(bare.details).toEqual({ status: 422 });
});

const WITHHELD = { message: 'Cloud session API could not create a session.', status: 422 };

test.each<[string, Record<string, unknown>]>([
  ['the whole key in the message', { message: 'bad test-cloud-key' }],
  ['a key cut at the display limit', { hint: `${'x'.repeat(499)}test-cloud-key` }],
  ['a key prefix at the display limit', { detail: `${'x'.repeat(491)}test-clou` }],
  ['a key split across fields', { message: 'see test-cl', hint: 'oud-key now' }],
  ['a key spaced with zero-width characters', { message: 't\u200best-clo\u2060ud-k ey' }],
  ['eight key characters in a row', { message: 'ends with st-cloudk' }],
  ['a key in dot-separated groups of seven', { message: 'test-cl.oud-key' }],
  [
    'a key in fullwidth characters',
    { message: '\uff54\uff45\uff53\uff54-\uff43\uff4c\uff4f\uff55\uff44' },
  ],
])('withholds server text that reveals %s', async (_, body) => {
  const error = await createRefused(422, body);
  expect({ message: error.message, status: error.details.status }).toEqual(WITHHELD);
  expect(error.details).toEqual({ status: 422 });
});

test('keeps server text that shares fewer than eight characters with the key', async () => {
  const error = await createRefused(422, { message: 'test-cl is not it', hint: 'Retry.' });
  expect(error.message).toBe('Cloud session API could not create a session: test-cl is not it');
  expect(error.details).toEqual({ status: 422, hint: 'Retry.' });
});

async function refusedWithKey(accessToken: string, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status: 422 })),
  );
  return (await createCloudSession(
    { cloudBaseUrl: 'https://cloud.example', accessToken },
    request,
    attempt,
    startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS }),
  ).catch((error: unknown) => error)) as { message: string; details: Record<string, unknown> };
}

test('shows server text that mentions only the public prefix of a credential', async () => {
  const error = await refusedWithKey('adc_live_Q7x9Lm2Pz4Rt8Vw1', {
    message: 'Keys start with adc_live_ or adc_refresh_.',
  });
  expect(error.message).toBe(
    'Cloud session API could not create a session: Keys start with adc_live_ or adc_refresh_.',
  );
});

test('a lowercase underscore-delimited secret is matched, not taken for a prefix', async () => {
  const key = 'adc_live_abcdefghijklmn_opqrstuvwx';
  const error = await refusedWithKey(key, { message: `echo ${key.slice(0, 23)}` });
  expect(error.message).toBe('Cloud session API could not create a session.');
  expect(JSON.stringify(error)).not.toContain('abcdefgh');
});

test('a key ending in a short segment still shows text that names only its prefix', async () => {
  const error = await refusedWithKey('adc_live_abcdefghijklmn_E', {
    message: 'Expected adc_live_ credentials',
  });
  expect(error.message).toBe(
    'Cloud session API could not create a session: Expected adc_live_ credentials',
  );
});

test('a short secret is matched whole', async () => {
  const shown = await refusedWithKey('adc_live_Ab3', { message: 'Expected adc_live_ credentials' });
  expect(shown.message).toContain('Expected adc_live_ credentials');
  const withheld = await refusedWithKey('adc_live_Ab3', { message: 'key adc_live_Ab3 rejected' });
  expect(withheld.message).toBe('Cloud session API could not create a session.');
});

test('a CLI access token still shows text that names only the adc_cli_ prefix', async () => {
  const token = 'adc_cli_cr3dQ7x9Lm2Pz4Rt';
  const shown = await refusedWithKey(token, { message: 'Expected adc_cli_ credentials' });
  expect(shown.message).toBe(
    'Cloud session API could not create a session: Expected adc_cli_ credentials',
  );
  const withheld = await refusedWithKey(token, { message: `rejected ${token}` });
  expect(withheld.message).toBe('Cloud session API could not create a session.');
});

test('403 setup_required that also carries the shortfall names both blockers in one error', async () => {
  const setupUrl = 'https://cloud.example/app/settings';
  const topUpUrl = 'https://cloud.example/app/billing#top-up';
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'Finish billing account setup before you can start a session.',
    setupUrl,
    requiredUsdMicros: '500000',
    availableUsdMicros: '0',
    shortfallUsdMicros: '500000',
    topUpUrl,
  });
  expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(error.message).toBe(
    'Finish billing account setup before you can start a session. The balance is also too low. It needs at least $0.50 and the balance is $0.00 (short by $0.50).',
  );
  expect(error.details).toEqual({
    status: 403,
    reason: 'setup_required',
    hint: `Finish setup and top up $0.50, then run the command again:\nSetup: ${setupUrl}\nTop up: ${topUpUrl}`,
    setupUrl,
    requiredUsdMicros: '500000',
    availableUsdMicros: '0',
    shortfallUsdMicros: '500000',
    topUpUrl,
  });
});

test('a team member with a short balance gets the owner step and no setup link', async () => {
  const error = await createRefused(403, {
    error: 'setup_required',
    message: 'Your team owner needs to finish setup before you can start a session.',
    shortfallUsdMicros: '500000',
  });
  expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(error.details.hint).toBe(
    'Ask the team owner to finish setup and top up $0.50, then run the command again.',
  );
  expect(error.details).not.toHaveProperty('setupUrl');
});
