import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withCapturedStderrAsync, withCapturedStdoutAsync } from '@agent-device/test-kit';
import type { BuildSupport, MachineBuild } from '@agent-device/plugins/contract';
import type { AppError } from '@agent-device/kernel/errors';
import { cloudEnv } from '../../../__tests__/cli-cloud-session.fixtures.ts';
import * as plugins from '../../connection/device-router-plugins.ts';
import { parseArgs } from '../../parser/args.ts';
import { previewBuild, sendBuild } from '../build.ts';
import { approval, artifact, fakeBuilder, fakeDevice } from './build.fixtures.ts';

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
type Reply = () => Response | Promise<Response>;

/** Answers each route from its queue. The last reply of a queue repeats. */
function service(replies: Record<string, Reply[]> = {}) {
  const queues: Record<string, Reply[]> = {
    'POST /quote': [quote()],
    'POST ': [json(202, { id, status: 'creating' })],
    'POST /id/heartbeat': [json(200, {})],
    'GET /id': [machine('ready', { access })],
    'DELETE /id': [json(202, { id, status: 'stopping' })],
    ...replies,
  };
  const calls: { route: string; body: unknown; key: string | null }[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer cloud-api-test-key');
    const route = `${init.method} ${url.pathname.replace('/v1/builds', '').replace(id, 'id')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ route, body, key: headers.get('Idempotency-Key') });
    const queue = queues[route] ?? assert.fail(route);
    return await (queue.length > 1 ? queue.shift()! : queue[0]!)();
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

async function build(support: BuildSupport = builder(), args = '', scenario = 'auto') {
  const host = fakeBuilder(support);
  const { AGENT_DEVICE_SESSION: _, ...cloud } = cloudEnv();
  Object.assign(host.env, cloud);
  const { flags } = parseArgs(`build --platform ios --send-source ${args}`.trim().split(' '));
  const { client, calls } = fakeDevice(scenario);
  let failure: AppError | undefined;
  let stdout = '';
  const stderr = await withCapturedStderrAsync(async () => {
    stdout = await withCapturedStdoutAsync(async () => {
      await sendBuild(host, flags, client).then(undefined, (error: AppError) => (failure = error));
    });
  });
  assert.ok(
    ![stdout, stderr, failure?.message, JSON.stringify(failure?.details)].join().includes(token),
  );
  return { host, stdout, stderr, calls, error: failure, details: failure?.details };
}

test('builds, stops the machine, then installs and opens with only a login', async () => {
  const charge = { status: 'final', usdMicros: '120000', usd: 0.12 };
  const { calls, sent } = service({
    'GET /id': [machine('ready'), machine('ready', { access }), machine('stopped', { charge })],
  });
  const support = builder();
  const { stdout, stderr, error, calls: device } = await build(support);
  assert.equal(error, undefined);
  assert.match(stdout, /confirmed org.example.Demo/);
  assert.match(
    stderr,
    /Paid from your DeviceRouter balance. DeviceRouter charges you at most \$1.25/,
  );
  assert.match(stderr, /built with \[redacted\]/);
  assert.match(stderr, /Cost: \$0.12\n$/);
  assert.deepEqual(device.slice(1), ['install', 'open', 'prepare', 'appstate']);
  expect(calls.slice(0, 2)).toEqual([
    { route: 'POST /quote', body: { platform: 'ios' }, key: null },
    { route: 'POST ', body: { quoteId: 'quote-1' }, key: expect.stringMatching(/^[\da-f-]{36}$/) },
  ]);
  assert.equal(calls[2]!.route, 'POST /id/heartbeat');
  assert.equal(sent('DELETE /id').length, 1);
  expect(support.prepareOnMachine).toHaveBeenCalledWith(
    expect.objectContaining({ platform: 'ios', target: undefined, configuration: undefined }),
  );
});

test('previews the payer and the most the build can cost without source facts', async () => {
  const { calls } = service();
  const { host } = await build(builder(), '--max-usd 0'); // Refused before any request.
  assert.equal(calls.length, 0);
  const { flags } = parseArgs('build --platform ios --scheme Secret --max-usd 0.5'.split(' '));
  const text = await withCapturedStdoutAsync(() => previewBuild(host, flags));
  assert.match(
    text,
    /No source was sent. Nothing was billed.\nPaid from .* at most \$0.50. To build/,
  );
  expect(calls).toEqual([{ route: 'POST /quote', body: { platform: 'ios' }, key: null }]);
});

test.each<[string, Record<string, Reply[]>, string, RegExp]>([
  ['a cap', { 'POST ': [json(422, { error: 'budget_exceeded' })] }, 'budget_exceeded', /\$1.25/],
  ['no access', { 'POST /quote': [json(404, {})] }, 'build_not_enabled', /not enabled/],
  [
    'no builder',
    { 'POST /quote': [json(200, { builders: [] })] },
    'build_service_unavailable',
    /./,
  ],
  [
    'an expired quote with a higher price',
    {
      'POST /quote': [quote(), quote({ routerUsdMicros: 2_000_000 })],
      'POST ': [json(409, { error: 'quote_unavailable' })],
    },
    'build_quote_changed',
    /\$1.25 to \$2.00/,
  ],
  [
    'a low balance',
    {
      'POST ': [
        json(402, {
          error: 'insufficient_balance',
          requiredUsdMicros: '1250000',
          availableUsdMicros: '250000',
          shortfallUsdMicros: '1000000',
          topUpUrl: 'https://cloud.example/app/billing#top-up',
        }),
      ],
    },
    'insufficient_balance',
    /short by \$1.00/,
  ],
])('refuses %s without a machine', async (_, replies, reason, message) => {
  const { sent } = service(replies);
  const { error, details } = await build(builder(), '--max-usd 0.5');
  assert.match(error!.message, message);
  expect(details).toMatchObject({ reason });
  if (reason === 'insufficient_balance')
    assert.match(String(details!.hint), /Top up at https:\/\/cloud.example\/app\/billing#top-up/);
  const creates = sent('POST ');
  for (const { body } of creates) expect(body).toMatchObject({ maxUsdMicros: '500000' });
  if (creates.length) expect(details).toMatchObject({ job: { state: 'not-started' } });
  assert.ok(creates.length <= 1);
  assert.equal(sent('DELETE /id').length, 0);
});

test('accepts a new quote once at the same price with a new key', async () => {
  const { sent } = service({
    'POST /quote': [quote(), quote({ quoteId: 'quote-2' })],
    'POST ': [json(409, { error: 'quote_unavailable' }), machine('ready', { access })],
  });
  assert.equal((await build()).error, undefined);
  const [first, second] = sent('POST ');
  expect(second!.body).toEqual({ quoteId: 'quote-2' });
  assert.notEqual(first!.key, second!.key);
});

test.each(['lost response', '503 with an ID'])('starts one machine after a %s', async (kind) => {
  const lost = () => Promise.reject(new TypeError('fetch failed'));
  const { sent } = service({
    'POST ':
      kind === 'lost response'
        ? [lost, machine('ready', { access })]
        : [json(503, { id, error: 'builder_unavailable' })],
  });
  assert.equal((await build()).error, undefined);
  const creates = sent('POST ');
  assert.equal(creates.length, kind === 'lost response' ? 2 : 1);
  for (const create of creates) expect(create).toEqual(creates[0]);
  assert.equal(sent('DELETE /id').length, 1);
});

test.each<[string, Reply]>([
  ['a lost reply', () => Promise.reject(new TypeError('fetch failed'))],
  ['a success without an ID', json(200, {})],
])('reports %s that never improves as an uncertain job', async (_, reply) => {
  service({ 'POST ': [reply] });
  const { details } = await build();
  expect(details).toMatchObject({ reason: 'build_end_unconfirmed', job: { state: 'unknown' } });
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

test.each(['quoted', 'create sent', 'creating', 'building', 'stopping'])(
  'Ctrl-C while %s ends the machine once',
  async (state) => {
    const interrupt = (reply: Reply) => () => (cancel(), reply());
    const { sent } = service({
      ...(state === 'quoted' && { 'POST /quote': [interrupt(quote())] }),
      ...(state === 'create sent' && { 'POST ': [interrupt(machine('creating'))] }),
      ...(state === 'creating' && { 'GET /id': [interrupt(machine('creating'))] }),
      ...(state === 'stopping' && { 'DELETE /id': [interrupt(machine('stopping'))] }),
    });
    const work: MachineBuild = async (_, { signal }) => {
      const stopped = untilAborted(signal);
      cancel();
      return await stopped;
    };
    const { details } = await build(state === 'building' ? builder(work) : builder());
    expect(details).toMatchObject({ reason: 'build_canceled' });
    assert.equal(sent('POST ').length, state === 'quoted' ? 0 : 1);
    assert.equal(sent('DELETE /id').length, state === 'quoted' ? 0 : 1);
  },
);

test('refuses a plugin that cannot use a given machine before the create', async () => {
  const { sent } = service();
  const { error, details } = await build({ run: () => assert.fail('own account') });
  assert.match(error!.message, /too old/);
  expect(details).toMatchObject({ reason: 'build_provider_unavailable' });
  assert.equal(sent('POST ').length, 0);
});

test('redacts the machine token from a builder failure and refuses a plaintext machine', async () => {
  service();
  const failing: MachineBuild = async () => {
    throw new Error(`compile failed ${token}`);
  };
  const { error, details } = await build(builder(failing));
  assert.match(error!.message, /Job .* ended. compile failed \[redacted\]/);
  expect(details).toMatchObject({ reason: 'build_run_failed' });
  const plain = { apiUrl: 'http://machine.example', token };
  const { sent } = service({ 'GET /id': [machine('ready', { access: plain })] });
  const refused = await build(builder(() => assert.fail('sent the token')));
  expect(refused.details).toMatchObject({ reason: 'cloud_api_unexpected_answer' });
  assert.equal(sent('DELETE /id').length, 1);
});

test('the own-account path never contacts DeviceRouter and refuses --max-usd', async () => {
  const { calls } = service();
  const host = fakeBuilder(() => assert.fail('started'));
  await expect(
    sendBuild(host, { ...approval, maxUsd: '1' }, fakeDevice().client),
  ).rejects.toMatchObject({ details: { reason: 'build_invalid_options' } });
  await withCapturedStdoutAsync(() => previewBuild(host, { ...approval, sendSource: undefined }));
  assert.equal(calls.length, 0);
});
