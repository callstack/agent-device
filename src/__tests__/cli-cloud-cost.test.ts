import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  hostedDevice,
  connectArgs,
  stubCloudApi,
  locationOf,
} from './cli-cloud-session.fixtures.ts';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';

const { id } = hostedDevice;
const final = { status: 'final', usd: 0.16, usdMicros: '160000', billedSeconds: 60 };
const ending = () =>
  Response.json({ state: 'ending', charge: { status: 'pending' } }, { status: 202 });
const settled = (charge: unknown = final) => Response.json({ id, state: 'settled', charge });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connected() {
  const env = cloudEnv();
  const broker = stubCloudApi();
  expect((await runCliCapture([...connectArgs], { env })).code).toBeNull();
  broker.mockClear();
  return { env, broker };
}

test('disconnect prints the provisional amount and the final receipt stays readable after teardown', async () => {
  const { env, broker } = await connected();
  broker.mockResolvedValueOnce(
    settled({ ...final, status: 'provisional', finalBy: '2026-12-19T10:00:00.000Z' }),
  );
  const result = await runCliCapture(['disconnect'], { env });
  expect(result.stdout).toContain('Cost: $0.16 (provisional, final by 2026-12-19T10:00Z)');
  expect(result.stdout).toContain(id);
  broker.mockResolvedValueOnce(settled());
  const lookup = await runCliCapture(['connection', 'cost', id, '--json'], { env });
  expect(JSON.parse(lookup.stdout).data).toEqual({ cloudSessionId: id, charge: final });
  const [url, init] = broker.mock.calls.at(-1)!;
  expect(url.href).toBe('https://cloud.example/v1/sessions/' + id);
  expect(init.method).toBe('GET');
});

test('disconnect shows a waived amount separately from the zero charge', async () => {
  const { env, broker } = await connected();
  broker.mockResolvedValueOnce(
    settled({ ...final, usd: 0, usdMicros: '0', waivedUsd: 0.16, waivedUsdMicros: '160000' }),
  );
  expect((await runCliCapture(['disconnect'], { env })).stdout).toContain(
    'Cost: $0 (final), $0.16 waived',
  );
});

async function stopping(read: () => Response) {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const times: number[] = [];
  const start = Date.now();
  broker.mockImplementation(async (url, init) => {
    if (init.method === 'DELETE') {
      started.resolve();
      return ending();
    }
    expect(url.search).toBe('');
    times.push(Date.now() - start);
    return read();
  });
  const result = runCliCapture(['disconnect', '--json'], { env });
  await started.promise;
  return { result, times, env, broker };
}

test('a pending stop polls with backoff and preserves exact monetary strings', async () => {
  let count = 0;
  const { result, times } = await stopping(() =>
    ++count === 3
      ? settled()
      : Response.json({ id, state: 'ending', charge: { status: 'pending' } }),
  );
  await vi.advanceTimersByTimeAsync(14001);
  expect(JSON.parse((await result).stdout).data).toMatchObject({
    released: true,
    cloudSessionId: id,
    charge: final,
  });
  expect(times).toEqual([2000, 6000, 14000]);
});

test('the broker retry interval is a lower bound for the next read', async () => {
  let count = 0;
  const { result, times } = await stopping(() =>
    ++count === 1
      ? Response.json(
          { error: 'database_timeout' },
          { status: 503, headers: { 'retry-after': '9' } },
        )
      : settled(),
  );
  await vi.advanceTimersByTimeAsync(11001);
  expect((await result).code).toBeNull();
  expect(times).toEqual([2000, 11000]);
});

test('a two minute timeout keeps the session for retry without claiming release', async () => {
  const { result, times, env, broker } = await stopping(() =>
    Response.json({ id, state: 'ending', charge: { status: 'pending' } }),
  );
  await vi.advanceTimersByTimeAsync(120001);
  const reply = await result;
  expect(reply.code).toBeNull();
  expect(JSON.parse(reply.stdout).data).toMatchObject({
    released: false,
    cloudSessionId: id,
    charge: { status: 'pending' },
  });
  expect(times).toEqual([2000, 6000, 14000, 30000, 60000, 90000]);
  expect(readCloudConnection(locationOf(env))?.id).toBe(id);
  vi.useRealTimers();
  broker.mockResolvedValueOnce(settled());
  expect((await runCliCapture(['disconnect'], { env })).stdout).toContain('Cost: $0.16 (final)');
});

test.each(['Stop in the provider console.', 'cloud-api-test-key'])(
  'a stop refusal ends polling and filters broker prose (%s)',
  async (message) => {
    const { result, times, env } = await stopping(() =>
      Response.json({
        id,
        state: 'ending',
        stopError: 'refused',
        message,
        charge: { status: 'pending' },
      }),
    );
    await vi.advanceTimersByTimeAsync(2001);
    const reply = await result;
    expect(reply.code).not.toBeNull();
    expect(reply.stdout + reply.stderr).toContain(
      message === env.AGENT_DEVICE_CLOUD_API_KEY ? 'The provider refused' : message,
    );
    expect(reply.stdout + reply.stderr).not.toContain(env.AGENT_DEVICE_CLOUD_API_KEY);
    expect(times).toEqual([2000]);
    expect(readCloudConnection(locationOf(env))?.id).toBe(id);
  },
);

test('a concurrent stop can return a settled receipt through the ordinary session read', async () => {
  const { env, broker } = await connected();
  broker
    .mockResolvedValueOnce(Response.json({ error: 'session_not_running' }, { status: 409 }))
    .mockResolvedValueOnce(settled());
  const reply = await runCliCapture(['disconnect', '--json'], { env });
  expect(JSON.parse(reply.stdout).data).toMatchObject({ released: true, charge: final });
});

test.each(['{', JSON.stringify({ id: 'another', state: 'ending', charge: { status: 'pending' } })])(
  'an invalid 202 body cannot confirm a stop (%s)',
  async (body) => {
    const { env, broker } = await connected();
    broker.mockResolvedValueOnce(new Response(body, { status: 202 }));
    const reply = await runCliCapture(['disconnect', '--json'], { env });
    expect(reply.code).not.toBeNull();
    expect(readCloudConnection(locationOf(env))?.id).toBe(id);
  },
);
