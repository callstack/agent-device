import { afterEach, expect, test, vi } from 'vitest';
import { awaitCloudReadiness, type ReadinessIo } from './cloud-readiness.ts';

const origin = 'https://cloud.example';
const access = { cloudBaseUrl: origin, accessToken: 'test-cloud-key' };
const setupUrl = `${origin}/app/settings`;
const topUpUrl = `${origin}/app/billing#top-up`;
const setupBlocker = { error: 'setup_required', setupBy: 'caller', setupUrl };
const balanceBlocker = {
  error: 'insufficient_balance',
  requiredUsdMicros: '500000',
  availableUsdMicros: '0',
  shortfallUsdMicros: '500000',
  topUpUrl,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Answers each readiness check with the next reply and records the URLs it was asked for. */
function stubReadiness(...replies: Array<Response | Error>) {
  const urls: URL[] = [];
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    urls.push(url);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-cloud-key');
    const reply = replies.shift() ?? Response.json({ ready: true, blockers: [] });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { urls, fetchMock };
}

const blocked = (...blockers: unknown[]) => Response.json({ ready: false, blockers });

function fakeIo(overrides: Partial<ReadinessIo> = {}) {
  const output: string[] = [];
  const io = {
    interactive: true,
    canOpenBrowser: true,
    write: vi.fn((text: string) => {
      output.push(text);
    }),
    ask: vi.fn(async () => ''),
    openBrowser: vi.fn(async () => true),
    sleep: vi.fn(async () => undefined),
    ...overrides,
  } satisfies ReadinessIo;
  return { io, output: () => output.join('') };
}

const never = new AbortController().signal;

test('a ready account books at once and the check names the requested target', async () => {
  const { urls } = stubReadiness(Response.json({ ready: true, blockers: [] }));
  const { io } = fakeIo();

  await awaitCloudReadiness(access, { platform: 'ios', vendor: 'provider-a' }, io, never);

  expect(urls.map(String)).toEqual([
    `${origin}/v1/sessions/readiness?platform=ios&vendor=provider-a`,
  ]);
  expect(io.write).not.toHaveBeenCalled();
});

test('without a terminal, every blocker fails once in one ACCOUNT_ACTION_REQUIRED error', async () => {
  stubReadiness(
    blocked({ error: 'account_throttled', retryAfterSeconds: 30 }, setupBlocker, balanceBlocker),
  );
  const { io } = fakeIo({ interactive: false });

  const error = await awaitCloudReadiness(access, { platform: 'ios' }, io, never).catch(
    (error: unknown) => error,
  );

  expect(error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    message:
      'The cloud account cannot start a session yet. The account is limited for a while. The account setup is not finished. The balance is too low. It needs at least $0.50 and the balance is $0.00 (short by $0.50).',
    details: {
      reason: 'account_throttled',
      blockers: ['account_throttled', 'setup_required', 'insufficient_balance'],
      hint: `Wait 30 seconds for the account limit to lift, finish setup and top up $0.50, then run the command again:\nSetup: ${setupUrl}\nTop up: ${topUpUrl}`,
      setupBy: 'caller',
      setupUrl,
      requiredUsdMicros: '500000',
      availableUsdMicros: '0',
      shortfallUsdMicros: '500000',
      topUpUrl,
      retryAfterSeconds: 30,
    },
  });
  expect(io.write).not.toHaveBeenCalled();
  expect(io.ask).not.toHaveBeenCalled();
  expect(io.sleep).not.toHaveBeenCalled();
});

test('a team member is told to ask the team owner, with no setup link', async () => {
  stubReadiness(blocked({ error: 'setup_required', setupBy: 'team_owner', setupUrl }));
  const { io } = fakeIo({ interactive: false });

  const error = await awaitCloudReadiness(access, {}, io, never).catch((error: unknown) => error);

  expect(error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    message:
      'The cloud account cannot start a session yet. The team owner has not finished the account setup.',
    details: {
      reason: 'setup_required',
      setupBy: 'team_owner',
      hint: 'Ask the team owner to finish setup, then run the command again.',
    },
  });
  expect((error as { details: object }).details).not.toHaveProperty('setupUrl');
});

test('in a terminal, it lists the links, opens them, and polls until the account is ready', async () => {
  const { urls } = stubReadiness(
    blocked(setupBlocker, balanceBlocker),
    blocked(setupBlocker, balanceBlocker),
    blocked({ error: 'account_throttled', retryAfterSeconds: 30 }, balanceBlocker),
    Response.json({ ready: true, blockers: [] }),
  );
  const { io, output } = fakeIo();

  await awaitCloudReadiness(access, { platform: 'android' }, io, never, {
    intervalMs: 5_000,
    maxWaitMs: 600_000,
  });

  expect(io.ask).toHaveBeenCalledOnce();
  expect(io.openBrowser.mock.calls).toEqual([[setupUrl], [topUpUrl]]);
  // The throttle's Retry-After outlasts the interval, so the wait after it follows the throttle.
  expect(io.sleep.mock.calls.map(([ms]) => ms)).toEqual([5_000, 5_000, 30_000]);
  expect(urls).toHaveLength(4);
  expect(output()).toBe(
    [
      '',
      'The cloud account cannot start a session yet:',
      `  Finish setup: ${setupUrl}`,
      `  Top up $0.50: ${topUpUrl}`,
      'Waiting for the account to be ready. Checking every 5 seconds for up to 10 minutes. Press Ctrl-C to stop.',
      '',
      'Still needed:',
      '  Wait 30 seconds for the account limit to lift',
      `  Top up $0.50: ${topUpUrl}`,
      'The account is ready. Starting the session.',
      '',
    ].join('\n'),
  );
});

test('a declined prompt opens nothing, and Ctrl-C ends the wait with what is still missing', async () => {
  stubReadiness(blocked(balanceBlocker), blocked(balanceBlocker));
  const interrupt = new AbortController();
  const { io } = fakeIo({
    ask: vi.fn(async () => 'n'),
    sleep: vi.fn(async (_ms: number, signal: AbortSignal) => {
      interrupt.abort();
      signal.throwIfAborted();
    }),
  });

  const error = await awaitCloudReadiness(access, {}, io, interrupt.signal).catch(
    (error: unknown) => error,
  );

  expect(io.openBrowser).not.toHaveBeenCalled();
  expect(error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    details: { reason: 'insufficient_balance', blockers: ['insufficient_balance'] },
  });
});

test('the wait ends with the blockers once the next check would pass the limit', async () => {
  stubReadiness(blocked(balanceBlocker), blocked(balanceBlocker));
  const { io } = fakeIo();

  const error = await awaitCloudReadiness(access, {}, io, never, {
    intervalMs: 5_000,
    maxWaitMs: 7_000,
  }).catch((error: unknown) => error);

  expect(io.sleep).toHaveBeenCalledOnce();
  expect(error).toMatchObject({ code: 'ACCOUNT_ACTION_REQUIRED' });
});

test.each([
  [
    'an older cloud without the check (404)',
    Response.json({ error: 'not_found' }, { status: 404 }),
  ],
  ['an unreachable cloud', new TypeError('fetch failed')],
  ['a server error', new Response(null, { status: 503 })],
  ['a blocker this client does not know', blocked({ error: 'future_blocker' })],
])('%s leaves the decision to session create', async (_name, reply) => {
  stubReadiness(reply);
  const { io } = fakeIo({ interactive: false });

  await expect(awaitCloudReadiness(access, {}, io, never)).resolves.toBeUndefined();
});

test('a link outside the cloud API origin is never shown', async () => {
  stubReadiness(
    blocked(
      { error: 'setup_required', setupBy: 'caller', setupUrl: 'https://evil.example/app/settings' },
      { ...balanceBlocker, topUpUrl: 'https://evil.example/app/billing' },
    ),
  );
  const { io } = fakeIo({ interactive: false });

  const error = await awaitCloudReadiness(access, {}, io, never).catch((error: unknown) => error);

  expect(JSON.stringify(error)).not.toContain('evil.example');
  expect((error as { details: { hint: string } }).details.hint).toBe(
    'Finish setup and top up $0.50, then run the command again.',
  );
});
