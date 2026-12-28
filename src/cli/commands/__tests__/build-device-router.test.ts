import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withCapturedStderrAsync, withCapturedStdoutAsync } from '@agent-device/test-kit';
import type { BuildSupport, MachineBuild } from '@agent-device/plugins/contract';
import { AppError } from '@agent-device/kernel/errors';
import { writeCliSession } from '../../auth-session.ts';
import { printHumanError } from '../../failure-output.ts';
import { cloudEnv } from '../../../__tests__/cli-cloud-session.fixtures.ts';
import * as plugins from '../../connection/device-router-plugins.ts';
import { parseArgs } from '../../parser/args.ts';
import { previewBuild, sendBuild } from '../build.ts';
import { approval, approvalArgs, artifact, fakeBuilder, fakeDevice } from './build.fixtures.ts';

const clock = vi.hoisted(() => ({ beat: Promise.withResolvers<void>() }));
vi.mock('@agent-device/host-kit/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/retry')>()),
  // Polls run at once. A heartbeat interval lasts until the test ends it.
  sleep: (ms: number, signal?: AbortSignal) =>
    ms < 10_000
      ? new Promise((resolve) => setImmediate(resolve))
      : Promise.race([
          clock.beat.promise,
          new Promise((resolve) => signal?.addEventListener('abort', resolve)),
        ]),
}));

beforeEach(() => {
  clock.beat = Promise.withResolvers();
  vi.spyOn(plugins, 'ensureDeviceRouterPlugins').mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks().unstubAllGlobals());

const id = '00000000-0000-4000-8000-000000000009';
const token = 'machine-secret-token';
const access = { apiUrl: 'https://machine.example', token };
const offer = {
  quoteId: 'quote-1',
  builder: 'fake',
  funding: 'credit',
  routerUsdMicros: 1_250_000,
  maxMinutes: 30,
};
const json = (status: number, body: unknown) => () => Response.json(body, { status });
const quote = (extra = {}) => json(200, { builders: [{ ...offer, ...extra }] });
const machine = (status: string, extra = {}) => json(200, { id, status, ...extra });
type Reply = (signal: AbortSignal) => Response | Promise<Response>;
const lost: Reply = () => Promise.reject(new TypeError('fetch failed'));

/** Answers each route from its queue. The last reply of a queue repeats. */
function service(replies: Record<string, Reply[]> = {}) {
  const queues: Record<string, Reply[]> = {
    refresh: [json(200, { accessToken: 'login-access-token' })],
    'POST /quote': [quote()],
    'POST ': [json(202, { id, status: 'creating' })],
    'POST /id/heartbeat': [json(200, {})],
    'GET /id': [machine('ready', { access })],
    'DELETE /id': [json(202, { id, status: 'stopping' })],
    ...replies,
  };
  const calls: { route: string; body: unknown; key: string | null }[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/cli-session/refresh'))
      return await (queues.refresh!.length > 1 ? queues.refresh!.shift()! : queues.refresh![0]!)(
        init.signal!,
      );
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toMatch(
      /^Bearer (cloud-api-test-key|login-access-token)$/,
    );
    const route = `${init.method} ${url.pathname.replace('/v1/builds', '').replace(id, 'id')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ route, body, key: headers.get('Idempotency-Key') });
    const queue = queues[route] ?? assert.fail(route);
    return await (queue.length > 1 ? queue.shift()! : queue[0]!)(init.signal!);
  });
  return { calls, sent: (route: string) => calls.filter((call) => call.route === route) };
}

const cancel = () => void process.listeners('SIGINT').at(-1)!('SIGINT');
const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason as Error)),
  );

function builder(work?: MachineBuild) {
  const prepareOnMachine = vi.fn<NonNullable<BuildSupport['prepareOnMachine']>>(
    async ({ outDir }) =>
      work ?? (async (_, { log }) => (log(`built with ${token}`), artifact(outDir))),
  );
  return { run: () => assert.fail('own account'), prepareOnMachine };
}

async function build(
  support: BuildSupport = builder(),
  args = '',
  login = false,
  env: Record<string, string> = {},
) {
  const host = fakeBuilder(support);
  const { AGENT_DEVICE_SESSION: _, ...cloud } = cloudEnv();
  Object.assign(host.env, cloud, env, login && { AGENT_DEVICE_CLOUD_API_KEY: undefined });
  if (login)
    writeCliSession({
      stateDir: cloud.AGENT_DEVICE_STATE_DIR,
      session: {
        version: 2,
        id: 'login',
        accountId: 'account',
        cloudBaseUrl: cloud.AGENT_DEVICE_CLOUD_BASE_URL,
        refreshCredential: 'refresh',
        createdAt: new Date().toISOString(),
      },
    });
  const { flags } = parseArgs(`build --platform ios --send-source ${args}`.trim().split(' '));
  flags.stateDir = cloud.AGENT_DEVICE_STATE_DIR;
  const { client, calls } = fakeDevice('auto');
  let failure: AppError | undefined;
  let stdout = '';
  const stderr = await withCapturedStderrAsync(async () => {
    stdout = await withCapturedStdoutAsync(async () => {
      await sendBuild(host, flags, client, []).then(
        undefined,
        (error: AppError) => (failure = error),
      );
    });
  });
  const failed = inspect(failure, { depth: Infinity, maxStringLength: Infinity });
  for (const hidden of [token, ...Object.values(env)])
    assert.ok(![stdout, stderr, failed].join().includes(hidden), hidden);
  return { host, stdout, stderr, calls, error: failure, details: failure?.details };
}

const preview = async (host: Parameters<typeof previewBuild>[0], args = '') => {
  const { flags } = parseArgs(`build --platform ios ${args}`.trim().split(' '));
  return await withCapturedStdoutAsync(() => previewBuild(host, flags));
};

test.each([true, false])('builds, stops, installs and opens (login=%s)', async (login) => {
  const charge = { status: 'final', usdMicros: '120000', usd: 0.12 };
  const { calls, sent } = service({
    'GET /id': [machine('ready'), machine('ready', { access }), machine('stopped', { charge })],
  });
  const support = builder();
  const { stdout, stderr, error, calls: device } = await build(support, '', login);
  assert.equal(error, undefined);
  assert.match(stdout, /confirmed org.example.Demo/);
  assert.match(stderr, /Paid from your DeviceRouter balance. .* at most \$1.25\./);
  assert.match(stderr, /built with \[redacted\]/);
  assert.match(stderr, /Cost: \$0.12\n$/);
  assert.deepEqual(device.slice(1), ['install', 'open', 'prepare', 'appstate']);
  expect(calls.slice(0, 3)).toEqual([
    { route: 'POST /quote', body: { platform: 'ios' }, key: null },
    { route: 'POST ', body: { quoteId: 'quote-1' }, key: expect.stringMatching(/^[\da-f-]{36}$/) },
    { route: 'POST /id/heartbeat', body: undefined, key: null },
  ]);
  assert.equal(sent('DELETE /id').length, 1);
  expect(support.prepareOnMachine).toHaveBeenCalledWith(
    expect.objectContaining({ platform: 'ios', target: undefined, configuration: undefined }),
  );
  expect(support.prepareOnMachine.mock.calls[0]![0]).not.toHaveProperty('xcodeVersion');
});

test.each([
  ['credit', 1_234_567, '1.234567', 'Final cost: see Billing in the DeviceRouter dashboard'],
  ['sponsored', 0, '0', 'Cost: $0.00 ($0.12 covered by the plan)'],
  ['provider_key', 0, '0', undefined],
])(
  'the previewed command builds up to the quoted maximum (%s)',
  async (funding, max, cap, cost) => {
    const covered = { usdMicros: '0', usd: 0, waivedUsdMicros: '120000', waivedUsd: 0.12 };
    const charge = funding === 'credit' ? { status: 'pending' } : { status: 'final', ...covered };
    const { calls, sent } = service({
      'POST /quote': [quote({ funding, routerUsdMicros: max })],
      'GET /id': [machine('ready', { access, charge })],
    });
    const { host } = await build(builder(), '--max-usd -1'); // Refused before any request.
    assert.equal(calls.length, 0);
    const text = await preview(host, '--scheme Secret');
    expect(calls).toEqual([{ route: 'POST /quote', body: { platform: 'ios' }, key: null }]);
    assert.match(text, /No source was sent. Nothing was billed./);
    if (funding === 'sponsored')
      assert.match(text, /Covered by your Sponsored plan. You pay \$0.00.\n/);
    const args = /--platform ios --send-source(.*)$/m.exec(text)![1]!;
    assert.equal(args, ` --max-usd ${cap}`);
    const { error, stderr } = await build(builder(), args.trim());
    assert.equal(error, undefined);
    const sentCap = max > 0 && { maxUsdMicros: String(max) };
    expect(sent('POST ')[0]!.body).toEqual({ quoteId: 'quote-1', ...sentCap });
    if (cost) assert.ok(stderr.includes(cost), stderr);
    else assert.doesNotMatch(stderr, /cost/i);
  },
);

test('a free preview does not approve a build that is paid from the balance later', async () => {
  const free = quote({ funding: 'sponsored', routerUsdMicros: 0 });
  const { sent } = service({ 'POST /quote': [free, quote()] });
  const { host } = await build(builder(), '--max-usd x'); // Refused before any request.
  const args = /--send-source (--max-usd .*)$/m.exec(await preview(host))![1]!;
  const { error, details } = await build(builder(), args);
  assert.match(error!.message, /does not fit in --max-usd. It can cost up to \$1.25/);
  expect(details).toMatchObject({ reason: 'budget_exceeded' });
  assert.equal(sent('POST /quote').length, 2);
  assert.equal(sent('POST ').length, 0);
});

test.each([0, 1])(
  'Ctrl-C while the login is refreshed after %i refused creates sends none',
  async (creates) => {
    const login = json(200, {
      accessToken: 'login-access-token',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const { sent } = service({
      refresh: [login, ...Array<Reply>(creates).fill(login), () => (cancel(), login())],
      'POST ': [json(503, { error: 'builder_unavailable' }), machine('ready', { access })],
    });
    const { error } = await build(builder(), '', true);
    assert.equal(error!.message, 'Build canceled. No machine was started.');
    assert.equal(sent('POST /quote').length, 1);
    assert.equal(sent('POST ').length, creates);
  },
);

test('a preview lists the files without a price or with a cap that is too low', async () => {
  service();
  const { host } = await build();
  const low = await preview(host, '--max-usd 0.5');
  assert.match(low, /does not fit in --max-usd. It can cost up to \$1.25/);
  assert.doesNotMatch(low, /To build/);
  Reflect.deleteProperty(host.env, 'AGENT_DEVICE_CLOUD_API_KEY_ORIGIN');
  assert.match(await preview(host), /Would send 1 file.*\nCloud API origin differs/);
  await expect(preview(host, '--max-usd x')).rejects.toThrow(/positive amount/);
});

const balance = {
  error: 'insufficient_balance',
  requiredUsdMicros: '1250000',
  availableUsdMicros: '250000',
  shortfallUsdMicros: '1000000',
  topUpUrl: 'https://cloud.example/app/billing#top-up',
};
test.each<[string, Record<string, Reply[]>, string, RegExp, string?]>([
  ['a low cap', {}, 'budget_exceeded', /\$1.25/, '--max-usd 0.5'],
  ['a cap', { 'POST ': [json(422, { error: 'budget_exceeded' })] }, 'budget_exceeded', /\$1.25/],
  [
    'an unfinished setup',
    { 'POST /quote': [json(403, { error: 'setup_required', message: 'x' })] },
    'setup_required',
    /^Finish/,
  ],
  ['no access', { 'POST /quote': [json(404, {})] }, 'build_not_enabled', /not enabled/],
  [
    'no builder',
    { 'POST /quote': [json(200, { builders: [] })] },
    'build_service_unavailable',
    /./,
  ],
  [
    'a limit',
    { 'POST ': [json(422, { error: 'key_budget_exceeded' })] },
    'key_budget_exceeded',
    /limit\.$/,
  ],
  [
    'an old quote',
    { 'POST ': [json(409, { error: 'quote_unavailable' })] },
    'build_quote_changed',
    /no longer valid/,
  ],
  ['a low balance', { 'POST ': [json(402, balance)] }, 'insufficient_balance', /short by \$1.00/],
])('refuses %s without a machine', async (name, replies, reason, message, args) => {
  const { sent } = service(replies);
  const { error, details } = await build(builder(), args);
  assert.match(error!.message, message);
  expect(details).toMatchObject({ reason });
  if (name === 'a low balance') assert.ok(String(details!.hint).includes(balance.topUpUrl));
  if (sent('POST ').length) expect(details).toMatchObject({ job: { state: 'not-started' } });
  assert.equal(sent('POST ').length, replies['POST '] ? 1 : 0);
  assert.equal(sent('DELETE /id').length, 0);
});

test.each<[string, Reply[]]>([
  ['a lost reply', [lost, machine('ready', { access })]],
  ['a refusal with an ID', [json(503, { id, error: 'builder_unavailable' })]],
])('starts one machine after %s', async (_, replies) => {
  const count = replies.length;
  const { sent } = service({ 'POST ': replies });
  assert.equal((await build()).error, undefined);
  const creates = sent('POST ');
  assert.equal(creates.length, count);
  for (const create of creates) expect(create).toEqual(creates[0]);
  assert.equal(sent('DELETE /id').length, 1);
});

test.each<[string, Reply]>([
  ['another lost reply', lost],
  ['a success without an ID', json(200, {})],
  ['a rate limit', json(429, { error: 'build_limit' })],
  ['an old quote', json(409, { error: 'quote_unavailable' })],
])('a lost create stays uncertain after %s', async (_, reply) => {
  const { sent } = service({ 'POST ': [lost, reply] });
  const { error, details } = await build();
  assert.match(error!.message, /A job may exist and still be running/);
  expect(details).toMatchObject({ reason: 'build_end_unconfirmed', job: { state: 'unknown' } });
  assert.equal(new Set(sent('POST ').map(({ key }) => key)).size, 1);
});

test.each(['heartbeat', 'builder error', 'refused start'])(
  'stops at a machine that is lost (%s)',
  async (found) => {
    const refused = machine('stopped', { error: 'vendor_refused' });
    const ready = machine('ready', { access });
    const { sent } = service({
      'GET /id': found === 'refused start' ? [refused] : [ready, ready, machine('stopping')],
    });
    const work: MachineBuild = async (_, { signal }) => {
      if (found === 'builder error') throw new Error('HTTP 404');
      clock.beat.resolve();
      return await untilAborted(signal);
    };
    const { details } = await build(builder(work));
    const reason = found === 'refused start' ? 'build_service_unavailable' : 'build_machine_lost';
    expect(details).toMatchObject({ reason, job: { state: 'ended', id } });
    assert.equal(sent('POST ').length, 1);
    assert.equal(sent('DELETE /id').length, 1);
  },
);

test.each<[string, number, number, string]>([
  ['quoted', 0, 0, 'No machine was started.'],
  ['preparing', 0, 0, 'No machine was started.'],
  ['no builder', 1, 0, 'No machine was started.'],
  ['create sent', 1, 1, 'Machine stopped.'],
  ['creating', 1, 1, 'Machine stopped.'],
  ['building', 1, 1, 'Machine stopped.'],
  ['stop lost', 1, 2, 'The machine may still run. DeviceRouter stops it within a few minutes.'],
])('Ctrl-C at %s', async (state, creates, stops, status) => {
  const interrupt =
    (reply: Reply): Reply =>
    (signal) => (cancel(), reply(signal));
  const at: Record<string, Record<string, Reply[]>> = {
    quoted: { 'POST /quote': [interrupt(quote())] },
    'no builder': { 'POST ': [interrupt(json(503, { error: 'builder_unavailable' }))] },
    'create sent': { 'POST ': [interrupt(machine('creating'))] },
    creating: { 'GET /id': [interrupt(machine('creating'))] },
    'stop lost': { 'DELETE /id': [lost] },
  };
  const { sent } = service(at[state]);
  const work: MachineBuild = async (_, { signal }) => {
    const stopped = untilAborted(signal);
    cancel();
    return await stopped;
  };
  const support = builder(state === 'building' || state === 'stop lost' ? work : undefined);
  const { prepareOnMachine } = support;
  if (state === 'preparing')
    support.prepareOnMachine = vi.fn(async (request) => (cancel(), prepareOnMachine(request)));
  const { error, details } = await build(support);
  assert.equal(
    await withCapturedStderrAsync(() => printHumanError(error!)),
    `Build canceled. ${status}\n`,
  );
  const reason = state === 'stop lost' ? 'build_end_unconfirmed' : 'build_canceled';
  expect(details).toMatchObject({ reason });
  assert.equal(sent('POST ').length, creates);
  assert.equal(sent('DELETE /id').length, stops);
});

test('Ctrl-C recovers a stalled create and stops its machine within the grace', async () => {
  const stalled: Reply = (signal) => (cancel(), untilAborted(signal));
  const { sent } = service({ 'POST ': [stalled, machine('creating')] });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const result = build();
    await vi.waitFor(() => assert.equal(sent('POST ').length, 1));
    await vi.advanceTimersByTimeAsync(2_000);
    assert.equal((await result).error!.message, 'Build canceled. Machine stopped.');
  } finally {
    vi.useRealTimers();
  }
  assert.equal(sent('POST ')[0]!.key, sent('POST ')[1]!.key);
  assert.equal(sent('DELETE /id').length, 1);
});

test('Ctrl-C while the machine stops keeps the finished app', async () => {
  const { sent } = service({
    'DELETE /id': [() => (cancel(), machine('stopping')())],
  });
  const { error, details } = await build();
  assert.match(error!.message, /Kept .*app.tar.gz/);
  expect(details).toMatchObject({ reason: 'build_canceled', job: { state: 'ended' } });
  assert.equal(sent('DELETE /id').length, 1);
});

test('repeats a stop without an answer and reports one that stays open', async () => {
  const { sent } = service({ 'DELETE /id': [json(503, {}), machine('stopping')] });
  const { stderr } = await build();
  assert.equal(sent('DELETE /id').length, 2);
  assert.doesNotMatch(stderr, /may still be running/);
  service({ 'DELETE /id': [lost] });
  assert.match((await build()).stderr, /Job .* may still be running/);
  service({ 'DELETE /id': [lost], 'GET /id': [machine('stopping')] });
  const { error, details } = await build();
  assert.match(error!.message, /stopped before the app was ready.* may still be running/);
  expect(details).toMatchObject({ reason: 'build_machine_lost' });
});

test('refuses a plugin that cannot use a given machine before the create', async () => {
  const { sent } = service();
  const { error, details } = await build({ run: () => assert.fail('own account') });
  assert.match(error!.message, /too old/);
  expect(details).toMatchObject({ reason: 'build_provider_unavailable' });
  assert.equal(sent('POST ').length, 0);
});

test('uses only the access of its own machine and keeps the token out of every error', async () => {
  const other = { apiUrl: 'https://other.example', token: 'other' };
  const mixed = json(200, { id: 'other', status: 'ready', access: other });
  service({
    'GET /id': [
      mixed,
      json(500, { id, status: 'ready', access: other }),
      machine('ready', { access }),
    ],
  });
  const failing: MachineBuild = (given) => {
    expect(given).toEqual(access);
    throw Object.assign(new Error('compile failed'), { code: token, cause: new Error(token) });
  };
  const { error, details } = await build(builder(failing));
  assert.match(error!.message, /Job .* ended. compile failed/);
  assert.equal(error!.cause, undefined);
  expect(details).toMatchObject({ reason: 'build_run_failed' });
  const plain = { apiUrl: 'http://machine.example', token };
  const { sent } = service({ 'GET /id': [machine('ready', { access: plain })] });
  const refused = await build(builder(() => assert.fail('sent the token')));
  expect(refused.details).toMatchObject({ reason: 'cloud_api_unexpected_answer' });
  assert.equal(sent('DELETE /id').length, 1);
});

test('--xcode reaches the builder, the output and the next command of the preview', async () => {
  const polls = () => [machine('ready'), machine('ready', { access }), machine('stopped')];
  service({ 'GET /id': polls() });
  const { host } = await build(builder(), '--max-usd x');
  const text = await preview(host, '--xcode 27');
  assert.match(text, /^Xcode version: 27$/m);
  assert.match(text, /--max-usd 1.25 --xcode 27$/m);
  const prepareOnMachine: BuildSupport['prepareOnMachine'] =
    async ({ outDir, xcodeVersion }) =>
    async () => ({ ...artifact(outDir), xcodeVersion: `${xcodeVersion}.1` });
  const support = { ...builder(), prepareOnMachine, xcode: true as const };
  const { stdout } = await build(support, '--xcode 27 --json');
  assert.equal(JSON.parse(stdout).data.xcodeVersion, '27.1');
});

test('a builder without --xcode support refuses on both routes before it starts', async () => {
  const { sent } = service();
  const support = builder();
  assert.match((await build(support, '--xcode=')).error!.message, /--xcode needs a version/);
  await expect(preview(fakeBuilder(support), '--xcode=')).rejects.toThrow(/needs a version/);
  const { error } = await build(support, '--xcode 27.1');
  assert.match(error!.message, /does not support --xcode/);
  assert.equal(sent('POST ').length, 0);
  expect(support.prepareOnMachine).not.toHaveBeenCalled();
  const { flags } = parseArgs([...approvalArgs, '--xcode', '27.1']);
  const own = sendBuild(fakeBuilder(support), flags, fakeDevice().client, []);
  await expect(own).rejects.toThrow(/does not support --xcode/);
});

test('the hint of a builder failure reaches the user without secrets', async () => {
  service();
  const refuse: MachineBuild = () => {
    const hint = `Choose another, not ${token}.`;
    throw new AppError('COMMAND_FAILED', 'refused', { hint });
  };
  const { details } = await build(builder(refuse));
  expect(details).toMatchObject({
    reason: 'build_run_failed',
    hint: 'Choose another, not [redacted].',
  });
});

test('the own-account path keeps its object, never contacts DeviceRouter and refuses --max-usd', async () => {
  const { calls } = service();
  const support = {
    async run(this: unknown) {
      assert.equal(this, support);
      throw new Error('reached');
    },
  };
  const host = fakeBuilder(support);
  const send = (flags: typeof approval) =>
    withCapturedStderrAsync(() => sendBuild(host, flags, fakeDevice().client, []));
  await expect(send(approval)).rejects.toThrow(/reached/);
  await expect(send({ ...approval, maxUsd: '1' })).rejects.toMatchObject({
    details: { reason: 'build_invalid_options' },
  });
  await withCapturedStdoutAsync(() => previewBuild(host, { ...approval, sendSource: undefined }));
  assert.equal(calls.length, 0);
});

const variables = { API_TOKEN: 'api-token-value', SIGNING: 'first-line-value\nsecond-line-value' };
const named = '--env API_TOKEN --env SIGNING';

const cloudKey = cloudEnv().AGENT_DEVICE_CLOUD_API_KEY!;
const daemon = '--daemon-auth-token daemon-token';
test.each<[string, string, string, string?, string?]>([
  ['a value', 'API_TOKEN=api-token-value', 'invalid'],
  ['an unset name', 'Unset_1234', 'unset'],
  ['an empty variable', 'EMPTY', 'unset'],
  ['the account key', 'AGENT_DEVICE_CLOUD_API_KEY', 'credential'],
  ['the build key', 'KEY', 'credential', 'build-account-key', '--build-key-env KEY'],
  ['a header with a key', 'COPY', 'credential', `Bearer ${cloudKey}`],
  ['the daemon token', 'COPY', 'credential', 'x daemon-token', daemon],
  ['a token format', 'COPY', 'credential', 'x=adc_refresh_-unknown', '--builder fake'],
])('refuses %s in --env before any request', async (_, name, kind, value = '', more = '') => {
  const { calls } = service();
  const args = `--env API_TOKEN --env ${name} ${more}`.trim();
  const env = { ...variables, ...(value && { [name]: value }) };
  const { host, error, details } = await build(builder(), args, false, env);
  const reason = `build_env_${kind}`;
  expect(details).toMatchObject({ reason });
  // Only a name that is set in the environment is shown. Other text can be a value.
  const shown = kind === 'credential' ? name : 'option 2';
  assert.ok(error!.message.startsWith(`--env ${shown} `));
  assert.equal(error!.message.includes(name), kind === 'credential');
  Object.assign(host.env, { EMPTY: '' });
  await expect(preview(host, args)).rejects.toMatchObject({ details: { reason } });
  assert.equal(calls.length, 0);
});

test('refuses the token of an attached session', async () => {
  const host = fakeBuilder(builder());
  Object.assign(host.env, { COPY: 'Bearer attached-token' });
  const { flags } = parseArgs([...approvalArgs, '--env', 'COPY']);
  const { client } = fakeDevice();
  await expect(sendBuild(host, flags, client, [undefined, 'attached-token'])).rejects.toMatchObject(
    { details: { reason: 'build_env_credential' } },
  );
});

test('a login token in a variable stops the build before a machine starts', async () => {
  const { sent } = service();
  const env = { SAFE: 'safe-value', COPY: 'Bearer login-access-token' };
  const args = '--env SAFE --env SAFE --env COPY';
  const { error, details } = await build(builder(), args, true, env);
  expect(details).toMatchObject({ reason: 'build_env_credential' });
  assert.match(error!.message, /^--env COPY contains a credential/);
  assert.equal(sent('POST ').length, 0);
});

test('the preview and its next command name the variables and never show a value', async () => {
  service();
  const { host } = await build(builder(), '--max-usd x', false, variables);
  Object.assign(host.env, { MODE: 'qa' });
  const text = await preview(host, `${named} --env MODE`);
  assert.match(text, /build: API_TOKEN, SIGNING, MODE\. Errors can show MODE: .* under 8/);
  const again = /run the command again with (.*)$/m.exec(text)![1]!;
  assert.match(again, /--max-usd 1.25 --env API_TOKEN --env SIGNING --env MODE$/);
  assert.equal(await preview(host, `${named} --env MODE ${again}`), text);
  const json = await preview(host, `${named} --json`);
  expect(JSON.parse(json).data.variables).toEqual(Object.keys(variables));
  for (const value of ['api-token-value', 'first-line', 'second-line'])
    assert.ok(![text, json].join().includes(value));
});

test.each(['success', 'failure', 'Ctrl-C'])(
  'gives the values to the build only and hides them after %s',
  async (scenario) => {
    const { calls } = service();
    const work =
      (outDir: string): MachineBuild =>
      async (_, { signal, log, variables: given }) => {
        expect(given).toEqual(variables);
        log(`read ${variables.API_TOKEN} and second-line-value`);
        if (scenario === 'success') return artifact(outDir);
        const text = `bad ${variables.API_TOKEN}: second-line-value`;
        if (scenario === 'failure') throw Object.assign(new Error(text), { cause: text });
        const stopped = untilAborted(signal);
        cancel();
        return await stopped.catch(() => assert.fail(text));
      };
    const prepareOnMachine = vi.fn<NonNullable<BuildSupport['prepareOnMachine']>>(
      async ({ outDir }) => work(outDir),
    );
    const support = { ...builder(), prepareOnMachine, variables: true as const };
    const result = await build(support, `${named} --json`, false, variables);
    assert.match(result.stderr, /read \[redacted\] and \[redacted\]/);
    assert.ok(!JSON.stringify([result.stdout, result.error?.message]).includes('second-line'));
    assert.equal(result.error === undefined, scenario === 'success');
    if (scenario === 'failure') assert.match(result.error!.message, /bad \[redacted\]/);
    for (const sent of [calls, prepareOnMachine.mock.calls])
      assert.doesNotMatch(JSON.stringify(sent), /api-token-value|-line-value/);
  },
);

test('a builder without variable support refuses on both routes before it starts', async () => {
  const { sent } = service();
  const support = Object.assign(builder(), { variables: 'false' as unknown as true });
  const { error, details } = await build(support, named, false, variables);
  assert.match(error!.message, /does not support --env/);
  expect(details).toMatchObject({ reason: 'build_provider_unavailable' });
  assert.equal(sent('POST ').length, 0);
  expect(support.prepareOnMachine).not.toHaveBeenCalled();
  const host = fakeBuilder(support);
  Object.assign(host.env, variables);
  const { flags } = parseArgs([...approvalArgs, '--env', 'API_TOKEN']);
  await expect(sendBuild(host, flags, fakeDevice().client, [])).rejects.toThrow(/support --env/);
});
