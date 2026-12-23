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
  const authorizations: Array<string | null> = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    urls.push(url);
    authorizations.push(new Headers(init.headers).get('authorization'));
    const reply = replies.shift() ?? Response.json({ ready: true, blockers: [] });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return Object.assign(urls, { authorizations });
}

const blocked = (...blockers: unknown[]) => Response.json({ ready: false, blockers });
const ready = () => Response.json({ ready: true, blockers: [] });

function fakeIo(overrides: Partial<ReadinessIo> = {}) {
  const output: string[] = [];
  const io = {
    interactive: true,
    canOpenBrowser: true,
    write: vi.fn((text: string) => {
      output.push(text);
    }),
    ask: vi.fn(async (_question: string, _signal: AbortSignal) => ''),
    openBrowser: vi.fn(async (_url: string, _signal: AbortSignal) => true),
    sleep: vi.fn(async (_ms: number, _signal: AbortSignal) => undefined),
  };
  return { io: { ...io, ...overrides }, mocks: io, output: () => output.join('') };
}

const never = new AbortController().signal;

async function failure(run: Promise<void>) {
  return (await run.then(
    () => undefined,
    (error: unknown) => error,
  )) as { code: string; message: string; details: Record<string, unknown> };
}

test('a ready account books at once and the check names the requested target', async () => {
  const urls = stubReadiness(ready());
  const { io, mocks } = fakeIo();

  await awaitCloudReadiness(access, { platform: 'ios', vendor: 'provider-a' }, io, never);

  expect(urls.map(String)).toEqual([
    `${origin}/v1/sessions/readiness?platform=ios&vendor=provider-a`,
  ]);
  expect(urls.authorizations).toEqual(['Bearer test-cloud-key']);
  expect(mocks.write).not.toHaveBeenCalled();
});

test('the check sends the accepts list create will send, and leaves out one too large for the query', async () => {
  const accepts = ['agent-device-daemon', { kind: 'plugin', plugin: '@agent-device/limrun' }];
  const urls = stubReadiness(ready(), ready());
  const { io } = fakeIo();

  await awaitCloudReadiness(access, { platform: 'ios', accepts }, io, never);
  const huge = Array.from({ length: 400 }, (_, index) => ({
    kind: 'plugin',
    plugin: `@agent-device/plugin-${index}`,
  }));
  await awaitCloudReadiness(access, { platform: 'ios', accepts: huge }, io, never);

  expect(urls[0]!.searchParams.get('platform')).toBe('ios');
  expect(JSON.parse(urls[0]!.searchParams.get('accepts')!)).toEqual(accepts);
  // Over 8 KB encoded, the check still runs for the platform, and create decides with the full list.
  expect(new URLSearchParams({ accepts: JSON.stringify(huge) }).toString().length).toBeGreaterThan(
    8 * 1024,
  );
  expect(urls[1]!.searchParams.get('platform')).toBe('ios');
  expect(urls[1]!.searchParams.has('accepts')).toBe(false);
});

test('a full set of sessions makes a terminal wait until one ends', async () => {
  const urls = stubReadiness(blocked({ error: 'concurrency_limit' }), ready());
  const { io, mocks, output } = fakeIo();

  await awaitCloudReadiness(access, {}, io, never);

  expect(urls).toHaveLength(2);
  expect(mocks.sleep).toHaveBeenCalledOnce();
  expect(output()).toContain('  Disconnect a cloud session or wait for one to end');
  expect(output()).toContain('The account is ready. Starting the session.');
});

test.each(['account_cap_exceeded', 'key_budget_exceeded'])(
  'a %s blocker fails at once with every blocker, even in a terminal',
  async (reason) => {
    stubReadiness(blocked(setupBlocker, { error: reason }));
    const { io, mocks } = fakeIo();

    const error = await failure(awaitCloudReadiness(access, {}, io, never));

    expect(error).toMatchObject({
      code: 'ACCOUNT_ACTION_REQUIRED',
      details: {
        reason: 'setup_required',
        blockers: ['setup_required', reason],
        hint: `Finish setup and raise the limit in the dashboard or wait for the next month, then run the command again:\nFinish setup: ${setupUrl}`,
      },
    });
    expect(error.message).toContain('so no session was started.');
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.sleep).not.toHaveBeenCalled();
  },
);

test.each([
  [
    'a reset date',
    { resetsAt: '2027-01-01T00:00:00Z', remainingUsdMicros: '200000' },
    ', or wait until it resets on 2027-01-01 00:00 UTC',
  ],
  [
    'budget left and no valid reset date',
    { resetsAt: 'next month', remainingUsdMicros: '200000' },
    ', or request a shorter session',
  ],
  ['neither', { remainingUsdMicros: '0' }, ''],
])(
  'a sponsored budget blocker with %s names the team owner and support',
  async (_name, fields, tail) => {
    stubReadiness(blocked({ error: 'sponsored_budget_exceeded', ...fields }));
    const { io, mocks } = fakeIo();

    const error = await failure(awaitCloudReadiness(access, {}, io, never));

    expect(error).toMatchObject({
      code: 'ACCOUNT_ACTION_REQUIRED',
      message:
        'The cloud account cannot start a session yet. The sponsored budget is used up, so no session was started.',
      details: {
        reason: 'sponsored_budget_exceeded',
        hint: `Ask your team owner to contact support to raise the sponsored budget${tail}, then run the command again.`,
      },
    });
    if ('resetsAt' in fields && fields.resetsAt === '2027-01-01T00:00:00Z') {
      expect(error.details.resetsAt).toBe('2027-01-01T00:00:00.000Z');
    } else {
      expect(error.details).not.toHaveProperty('resetsAt');
    }
    expect(mocks.sleep).not.toHaveBeenCalled();
  },
);

test('a cap that appears while the terminal waits ends the wait with every blocker', async () => {
  stubReadiness(
    blocked(balanceBlocker),
    blocked(balanceBlocker, { error: 'account_cap_exceeded' }),
  );
  const { io, output } = fakeIo({ canOpenBrowser: false });

  const error = await failure(awaitCloudReadiness(access, {}, io, never));

  expect(error.details.blockers).toEqual(['insufficient_balance', 'account_cap_exceeded']);
  expect(output()).not.toContain('The account is ready');
});

test('no vendor match is left to create only when no account blocker is reported', async () => {
  stubReadiness(blocked({ error: 'no_vendor_matches' }));
  const { io } = fakeIo({ interactive: false });
  await expect(awaitCloudReadiness(access, {}, io, never)).resolves.toBeUndefined();

  stubReadiness(blocked(setupBlocker, { error: 'no_vendor_matches' }));
  const error = await failure(awaitCloudReadiness(access, {}, io, never));
  expect(error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    details: { reason: 'setup_required', blockers: ['setup_required'] },
  });

  stubReadiness(
    blocked(balanceBlocker),
    blocked(balanceBlocker, { error: 'no_vendor_matches' }),
    blocked({ error: 'no_vendor_matches' }),
  );
  const waiting = fakeIo({ canOpenBrowser: false });
  await expect(awaitCloudReadiness(access, {}, waiting.io, never)).resolves.toBeUndefined();
  expect(waiting.mocks.sleep).toHaveBeenCalledTimes(2);
  expect(waiting.output()).not.toContain('The account is ready');
});

test('a forced replacement ignores the session limit and keeps every other blocker', async () => {
  stubReadiness(blocked({ error: 'concurrency_limit' }));
  const { io, mocks } = fakeIo({ interactive: false });
  await expect(
    awaitCloudReadiness(access, {}, io, never, { replaces: true }),
  ).resolves.toBeUndefined();
  expect(mocks.sleep).not.toHaveBeenCalled();

  stubReadiness(blocked({ error: 'concurrency_limit' }, setupBlocker));
  const error = await failure(awaitCloudReadiness(access, {}, io, never, { replaces: true }));
  expect(error.details.blockers).toEqual(['setup_required']);

  // In a terminal, a later reply blocked only by the session limit ends the wait as ready.
  stubReadiness(blocked(balanceBlocker), blocked({ error: 'concurrency_limit' }));
  const waiting = fakeIo({ canOpenBrowser: false });
  await awaitCloudReadiness(access, {}, waiting.io, never, { replaces: true });
  expect(waiting.output()).toContain('The account is ready. Starting the session.');
});

test('a reason or reset date that is a cloud credential is never reported', async () => {
  const credentialed = {
    ...access,
    credentials: ['account_cap_exceeded', '2037-08-14T00'],
  };
  stubReadiness(blocked(setupBlocker, { error: 'account_cap_exceeded' }));
  const { io } = fakeIo({ interactive: false });
  const capped = await failure(awaitCloudReadiness(credentialed, {}, io, never));
  expect(capped.details.blockers).toEqual(['setup_required', 'unknown_blocker']);
  expect(JSON.stringify(capped.details)).not.toContain('account_cap_exceeded');

  stubReadiness(
    blocked({ error: 'sponsored_budget_exceeded', resetsAt: '2037-08-14T01:23:45+01:00' }),
  );
  const sponsored = await failure(awaitCloudReadiness(credentialed, {}, io, never));
  expect(JSON.stringify(sponsored)).not.toContain('2037-08-14');
  expect(sponsored.details.hint).toBe(
    'Ask your team owner to contact support to raise the sponsored budget, then run the command again.',
  );
});

test('without a terminal, every blocker fails once in one ACCOUNT_ACTION_REQUIRED error', async () => {
  stubReadiness(
    blocked({ error: 'account_throttled', retryAfterSeconds: 30 }, setupBlocker, balanceBlocker),
  );
  const { io, mocks } = fakeIo({ interactive: false });

  const error = await failure(awaitCloudReadiness(access, { platform: 'ios' }, io, never));

  expect(error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    message:
      'The cloud account cannot start a session yet. The account is limited for a while. The account setup is not finished. The balance is too low. It needs at least $0.50 and the balance is $0.00 (short by $0.50).',
    details: {
      reason: 'account_throttled',
      blockers: ['account_throttled', 'setup_required', 'insufficient_balance'],
      hint: `Wait 30 seconds for the account limit to lift, finish setup and top up the balance, then run the command again:\nFinish setup: ${setupUrl}\nTop up: ${topUpUrl}`,
      setupBy: 'caller',
      setupUrl,
      requiredUsdMicros: '500000',
      availableUsdMicros: '0',
      shortfallUsdMicros: '500000',
      topUpUrl,
      retryAfterSeconds: 30,
    },
  });
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.ask).not.toHaveBeenCalled();
  expect(mocks.sleep).not.toHaveBeenCalled();
});

test('a team member is told to ask the team owner, with no setup link', async () => {
  stubReadiness(blocked({ error: 'setup_required', setupBy: 'team_owner', setupUrl }));
  const { io } = fakeIo({ interactive: false });

  const error = await failure(awaitCloudReadiness(access, {}, io, never));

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
  expect(error.details).not.toHaveProperty('setupUrl');
});

test('in a terminal, it lists the links, opens them, and polls until the account is ready', async () => {
  const urls = stubReadiness(
    blocked(setupBlocker, balanceBlocker),
    blocked(setupBlocker, balanceBlocker),
    blocked({ error: 'account_throttled', retryAfterSeconds: 2 }, balanceBlocker),
    ready(),
  );
  const { io, mocks, output } = fakeIo();

  await awaitCloudReadiness(access, { platform: 'android' }, io, never, {
    intervalMs: 5_000,
    maxWaitMs: 600_000,
  });

  expect(mocks.ask).toHaveBeenCalledOnce();
  expect(mocks.openBrowser.mock.calls.map(([url]) => url)).toEqual([setupUrl, topUpUrl]);
  // The account limit's own delay replaces the interval, even when it is shorter.
  expect(mocks.sleep.mock.calls.map(([ms]) => ms)).toEqual([5_000, 5_000, 2_000]);
  expect(urls).toHaveLength(4);
  expect(output()).toBe(
    [
      '',
      'The cloud account cannot start a session yet:',
      `  Finish setup: ${setupUrl}`,
      `  Top up: ${topUpUrl}`,
      'Waiting for the account to be ready. Checking every 5 seconds for up to 10 minutes. Press Ctrl-C to stop.',
      '',
      'Still needed:',
      '  Wait 2 seconds for the account limit to lift',
      `  Top up: ${topUpUrl}`,
      'The account is ready. Starting the session.',
      '',
    ].join('\n'),
  );
});

test('once blocked, an unreadable reply keeps waiting and only an explicit ready ends the wait', async () => {
  const urls = stubReadiness(
    blocked(balanceBlocker),
    new Response(null, { status: 503 }),
    Response.json({ error: 'not_found' }, { status: 404 }),
    new TypeError('fetch failed'),
    ready(),
  );
  const { io, output } = fakeIo({ canOpenBrowser: false });

  await awaitCloudReadiness(access, {}, io, never);

  expect(urls).toHaveLength(5);
  expect(output().match(/The account is ready/g)).toHaveLength(1);
  expect(output()).not.toContain('Still needed');
});

test('Ctrl-C during the first check is the typed cancellation and never reads as unknown', async () => {
  const interrupt = new AbortController();
  vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
    interrupt.abort();
    init.signal?.throwIfAborted();
    return ready();
  });
  const { io } = fakeIo();

  const error = await failure(awaitCloudReadiness(access, {}, io, interrupt.signal));

  expect(error).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'connect_cancelled', stage: 'readiness', blockers: [] },
  });
});

test('a declined prompt opens nothing, and Ctrl-C ends the wait with what is still missing', async () => {
  stubReadiness(blocked(balanceBlocker), blocked(balanceBlocker));
  const interrupt = new AbortController();
  const { io, mocks } = fakeIo({
    ask: vi.fn(async () => 'n'),
    sleep: vi.fn(async (_ms: number, signal: AbortSignal) => {
      interrupt.abort();
      signal.throwIfAborted();
    }),
  });

  const error = await failure(awaitCloudReadiness(access, {}, io, interrupt.signal));

  expect(mocks.openBrowser).not.toHaveBeenCalled();
  expect(error).toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: 'connect_cancelled',
      stage: 'readiness',
      blockers: ['insufficient_balance'],
      topUpUrl,
    },
  });
});

test('Ctrl-C during the first browser launch opens no further link', async () => {
  stubReadiness(blocked(setupBlocker, balanceBlocker));
  const interrupt = new AbortController();
  const { io, mocks } = fakeIo({
    openBrowser: vi.fn(async () => {
      interrupt.abort();
      return true;
    }),
  });

  const error = await failure(awaitCloudReadiness(access, {}, io, interrupt.signal));

  expect(mocks.openBrowser).not.toHaveBeenCalled();
  expect(io.openBrowser).toHaveBeenCalledOnce();
  expect(error.details.reason).toBe('connect_cancelled');
});

test('the wait ends with the last blockers at its deadline, even mid-prompt', async () => {
  stubReadiness(blocked(balanceBlocker));
  const { io } = fakeIo({
    ask: (_question: string, signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  });

  const error = await failure(
    awaitCloudReadiness(access, {}, io, never, { intervalMs: 5_000, maxWaitMs: 20 }),
  );

  expect(error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    details: { blockers: ['insufficient_balance'] },
  });
});

test('a ready reply that finishes after the deadline does not count', async () => {
  const replies = [blocked(balanceBlocker)];
  vi.stubGlobal('fetch', async () => {
    const reply = replies.shift();
    if (reply) return reply;
    // The reply arrives after the deadline, before the timer could fire.
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 120_000);
    return ready();
  });
  const { io, output } = fakeIo({ canOpenBrowser: false });

  try {
    const error = await failure(
      awaitCloudReadiness(access, {}, io, never, { intervalMs: 5_000, maxWaitMs: 60_000 }),
    );

    expect(error).toMatchObject({
      code: 'ACCOUNT_ACTION_REQUIRED',
      details: { blockers: ['insufficient_balance'] },
    });
    expect(output()).not.toContain('The account is ready');
  } finally {
    vi.restoreAllMocks();
  }
});

test('a recheck after the replaced connection changes shares one 30-minute wait', async () => {
  let now = 1_000_000;
  const start = now;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const endsAt = start + 30 * 60_000;
  try {
    // The first wait, for generation A, runs 29 minutes before the account is ready.
    stubReadiness(blocked(balanceBlocker), ready());
    const first = fakeIo({
      canOpenBrowser: false,
      sleep: vi.fn(async () => {
        now += 29 * 60_000;
      }),
    });
    await awaitCloudReadiness(access, {}, first.io, never, { endsAt });

    // Generation A was disconnected, so connect checks again; a competing session holds the slot.
    stubReadiness(...Array.from({ length: 20 }, () => blocked({ error: 'concurrency_limit' })));
    const second = fakeIo({
      sleep: vi.fn(async () => {
        now += 5_000;
      }),
    });
    const error = await failure(awaitCloudReadiness(access, {}, second.io, never, { endsAt }));

    expect(second.output()).toContain('for up to 1 minute.');
    expect(error).toMatchObject({
      code: 'ACCOUNT_ACTION_REQUIRED',
      details: { blockers: ['concurrency_limit'] },
    });
    expect(now - start).toBeLessThanOrEqual(30 * 60_000);

    // A recheck that starts after the shared wait ended stops at once with the typed timeout.
    stubReadiness(blocked({ error: 'concurrency_limit' }));
    const late = fakeIo();
    const expired = await failure(awaitCloudReadiness(access, {}, late.io, never, { endsAt }));
    expect(expired.details).toMatchObject({ reason: 'connect_timeout', stage: 'readiness' });
    expect(late.mocks.sleep).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

test('a recheck near the shared deadline never books on a late reply', async () => {
  let now = 1_000_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const endsAt = now + 1_000;
  const late = (reply: Response) => async () => {
    // The reply arrives after the shared deadline, before its timer could fire.
    now = endsAt + 1;
    return reply;
  };
  const { io } = fakeIo();
  try {
    vi.stubGlobal('fetch', late(ready()));
    const timedOut = await failure(awaitCloudReadiness(access, {}, io, never, { endsAt }));
    expect(timedOut).toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'connect_timeout', stage: 'readiness' },
    });

    now = endsAt - 500;
    vi.stubGlobal('fetch', late(blocked({ error: 'concurrency_limit' })));
    const blockedLate = await failure(awaitCloudReadiness(access, {}, io, never, { endsAt }));
    expect(blockedLate).toMatchObject({
      code: 'ACCOUNT_ACTION_REQUIRED',
      details: { blockers: ['concurrency_limit'] },
    });

    const fetchMock = vi.fn(async () => ready());
    vi.stubGlobal('fetch', fetchMock);
    const started = await failure(awaitCloudReadiness(access, {}, io, never, { endsAt }));
    expect(started.details.reason).toBe('connect_timeout');
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

test('a reason this client does not know is still reported next to a known one', async () => {
  stubReadiness(blocked({ error: 'identity_review' }, setupBlocker, { error: 'Bad Reason!' }));
  const { io } = fakeIo({ interactive: false });

  const error = await failure(awaitCloudReadiness(access, {}, io, never));

  expect(error.details.blockers).toEqual(['identity_review', 'setup_required', 'unknown_blocker']);
  expect(error.details.reason).toBe('setup_required');
  expect(error.message).toContain('The cloud reports another blocker (identity_review).');
});

test('amounts or links that reveal a cloud credential are dropped, and the reason stays', async () => {
  const credentialed = { ...access, credentials: ['5551234567890123456'] };
  stubReadiness(
    blocked({
      ...balanceBlocker,
      shortfallUsdMicros: '5551234567890123456',
    }),
  );
  const { io } = fakeIo({ interactive: false });

  const error = await failure(awaitCloudReadiness(credentialed, {}, io, never));

  expect(JSON.stringify(error)).not.toContain('5551234567890123456');
  expect(error.details).toMatchObject({ reason: 'insufficient_balance' });
  expect(error.details).not.toHaveProperty('topUpUrl');
  expect(error.details.hint).toBe('Top up the balance, then run the command again.');
});

test.each([
  [
    'an older cloud without the check (404)',
    Response.json({ error: 'not_found' }, { status: 404 }),
  ],
  ['an unreachable cloud', new TypeError('fetch failed')],
  ['a server error', new Response(null, { status: 503 })],
  ['a blocker this client does not know', blocked({ error: 'future_blocker' })],
])('on the first check, %s leaves the decision to session create', async (_name, reply) => {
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

  const error = await failure(awaitCloudReadiness(access, {}, io, never));

  expect(JSON.stringify(error)).not.toContain('evil.example');
  expect(error.details.hint).toBe(
    'Finish setup and top up the balance, then run the command again.',
  );
});
