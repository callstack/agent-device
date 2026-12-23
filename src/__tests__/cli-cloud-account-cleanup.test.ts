import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';
import { cloudEnv, connectArgs, stubCloudApi } from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([
  {
    kind: 'setup',
    status: 403,
    body: {
      error: 'setup_required',
      message: 'Finish setup before you can start a session.',
      setupUrl: 'https://cloud.example/app/settings',
    },
  },
  {
    kind: 'balance',
    status: 402,
    body: {
      error: 'insufficient_balance',
      shortfallUsdMicros: '500000',
      topUpUrl: 'https://cloud.example/app/billing#top-up',
    },
  },
  { kind: 'key limit', status: 402, body: { error: 'key_budget_exceeded' } },
  { kind: 'account cap', status: 422, body: { error: 'account_cap_exceeded' } },
])(
  'a $kind refusal with an unconfirmed cleanup keeps only the cleanup hint in --json',
  async ({ status, body }) => {
    const env = cloudEnv();
    const fetchMock = stubCloudApi();
    fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    const refused = await runCliCapture(connectArgs, { env });
    const { error } = JSON.parse(refused.stdout);
    expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
    expect(error.details).toMatchObject({ reason: body.error, cleanup: 'unconfirmed' });
    expect(error.hint).toBe(
      'Run agent-device disconnect --session <name> to end what this connect left. If the hosted broker is still allocating, retry it after a minute; the lease and session also expire on their own.',
    );
  },
);

test('a setup refusal without an accepted link keeps the diagnostics hint in --json', async () => {
  const env = cloudEnv();
  const fetchMock = stubCloudApi();
  fetchMock.mockResolvedValueOnce(
    Response.json(
      {
        error: 'setup_required',
        message: 'Your team owner needs to finish setup before you can start a session.',
      },
      { status: 403 },
    ),
  );
  fetchMock.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
  const refused = await runCliCapture(connectArgs, { env });
  const { error } = JSON.parse(refused.stdout);
  expect(error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(error.hint).toBe('Read the diagnostics log for the failing step.');
  expect(error.details).toEqual({ status: 403, reason: 'setup_required', cleanup: 'released' });
});
