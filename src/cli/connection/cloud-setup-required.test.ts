import { afterEach, expect, test, vi } from 'vitest';
import { HOSTED_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';
import { createCloudSession, isDefinitiveCloudCreateRejection } from './cloud-session-api.ts';

const access = { cloudBaseUrl: 'https://cloud.example.test', accessToken: 'test-cloud-key' };
const request = {
  platform: 'ios',
  vendor: 'provider-a',
  accepts: ['agent-device-daemon'],
  maxMinutes: 15,
} as const;
const attempt = { key: 'cloud-key', observeId: () => undefined };

afterEach(() => {
  vi.unstubAllGlobals();
});

async function create(status: number, body: unknown, headers?: HeadersInit) {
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
  const setupUrl = 'https://cloud.example.test/app/settings?scope=acct_1';
  const error = await create(403, {
    error: 'setup_required',
    message: 'Finish billing account setup before you can start a session.',
    setupUrl,
  });
  expect(isDefinitiveCloudCreateRejection(error)).toBe(true);
  expect(error.code).toBe('COMMAND_FAILED');
  expect(error.message).toBe('Finish billing account setup before you can start a session.');
  expect(error.details).toEqual({
    status: 403,
    reason: 'setup_required',
    hint: `Open ${setupUrl} to finish setup, then try again.`,
    setupUrl,
  });
  expect(JSON.stringify(error.details)).not.toMatch(/daemon|metadata/i);
});

test('403 setup_required for a team member has no link', async () => {
  const error = await create(403, {
    error: 'setup_required',
    message: 'Your team owner needs to finish setup before you can start a session.',
  });
  expect(error.code).toBe('COMMAND_FAILED');
  expect(error.message).toBe(
    'Your team owner needs to finish setup before you can start a session.',
  );
  expect(error.details).toEqual({ status: 403, reason: 'setup_required' });
});

test.each([
  'javascript:alert(1)',
  'ftp://cloud.example.test/setup',
  'https://cloud.example.test/setup\u001b[31m',
  'https://cloud.example.test/a b',
  'https://user:pass@cloud.example.test/setup',
])('drops the unsafe setupUrl %j', async (setupUrl) => {
  const error = await create(403, { error: 'setup_required', message: 'Finish setup.', setupUrl });
  expect(error.details).toEqual({ status: 403, reason: 'setup_required' });
});

test('replaces a setup_required message that carries control characters', async () => {
  const error = await create(403, { error: 'setup_required', message: 'bad\u001b[2Jmessage' });
  expect(error.message).toBe('Finish the cloud account setup before you can start a session.');
});

test('a 403 without the setup marker stays an authentication error', async () => {
  const error = await create(403, { error: 'forbidden' });
  expect(error.code).toBe('UNAUTHORIZED');
});

test('402 insufficient_balance names the balance and keeps an in-origin top-up link', async () => {
  const error = await create(402, {
    error: 'insufficient_balance',
    topUpUrl: 'https://cloud.example.test/app/billing',
  });
  expect(error.message).toContain('balance is too low');
  expect(error.details.hint).toContain('https://cloud.example.test/app/billing');
});

test('429 concurrency_limit says to disconnect a session and is not a retry', async () => {
  const error = await create(429, { error: 'concurrency_limit' }, { 'retry-after': '1' });
  expect(error.message).toContain('maximum number of cloud sessions');
  expect(error.details).toEqual({ status: 429, reason: 'concurrency_limit' });
});
