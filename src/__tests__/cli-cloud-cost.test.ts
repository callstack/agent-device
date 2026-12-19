import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  hostedDevice,
  connectArgs,
  stubCloudApi,
  locationOf,
} from './cli-cloud-session.fixtures.ts';
import {
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { endCloudSession } from '../cli/connection/cloud-session-api.ts';

const { id } = hostedDevice;
const final = { status: 'final', usd: 0.16, usdMicros: '160000', billedSeconds: 60 };
const ending = (headers?: HeadersInit) =>
  Response.json({ state: 'ending', charge: { status: 'pending' } }, { status: 202, headers });
const pending = () => Response.json({ id, state: 'ending', charge: { status: 'pending' } });
const busy = (seconds: string) =>
  Response.json(
    { error: 'database_timeout' },
    { status: 503, headers: { 'retry-after': seconds } },
  );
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

async function stopping(read: () => Response, stop = ending) {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const times: number[] = [];
  const start = Date.now();
  broker.mockImplementation(async (url, init) => {
    if (init.method === 'DELETE') {
      started.resolve();
      return stop();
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
  const { result, times } = await stopping(() => (++count === 3 ? settled() : pending()));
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
  const { result, times } = await stopping(() => (++count === 1 ? busy('9') : settled()));
  await vi.advanceTimersByTimeAsync(11001);
  expect((await result).code).toBeNull();
  expect(times).toEqual([2000, 11000]);
});

test('a two minute timeout keeps the session for retry without claiming release', async () => {
  const { result, times, env, broker } = await stopping(pending);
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

test('a stop accepted with a retry interval waits that long before the first read', async () => {
  const { result, times } = await stopping(settled, () => ending({ 'retry-after': '15' }));
  await vi.advanceTimersByTimeAsync(15001);
  expect((await result).code).toBeNull();
  expect(times).toEqual([15000]);
});

test('an ended session with a pending charge is read again until the charge settles', async () => {
  let count = 0;
  const { result, times } = await stopping(() =>
    ++count === 1 ? settled({ status: 'pending' }) : settled(),
  );
  await vi.advanceTimersByTimeAsync(4001);
  expect(JSON.parse((await result).stdout).data).toMatchObject({ released: true, charge: final });
  // The confirmed end is saved first; the charge reads then start their own backoff.
  expect(times).toEqual([2000, 4000]);
});

test('a stop conflict waits out a database timeout before it confirms the end', async () => {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  broker
    .mockResolvedValueOnce(Response.json({ error: 'session_not_running' }, { status: 409 }))
    .mockResolvedValueOnce(busy('5'))
    .mockResolvedValueOnce(settled());
  const result = runCliCapture(['disconnect', '--json'], { env });
  await vi.advanceTimersByTimeAsync(5001);
  expect(JSON.parse((await result).stdout).data).toMatchObject({ released: true, charge: final });
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['DELETE', 'GET', 'GET']);
});

test('a recovered booking that the provider refused to stop shows the refusal without another stop', async () => {
  const { env, broker } = await connected();
  const location = locationOf(env);
  writeCloudConnection(location, { ...readCloudConnection(location)!, accountBinding: undefined });
  broker.mockResolvedValueOnce(
    Response.json({ id, state: 'ending', stopError: 'refused', message: 'Stop in the console.' }),
  );
  const reply = await runCliCapture(['disconnect'], { env });
  expect(reply.code).toBe(1);
  expect(reply.stderr).toContain('Stop in the console.');
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
});

test('a receiptless disconnect still prints the cloud session ID', async () => {
  const { env } = await connected();
  const { stdout } = await runCliCapture(['disconnect'], { env });
  expect(stdout).toContain(`Cloud session: ${id}`);
  expect(stdout).not.toContain('Cost:');
});

test('connection cost reads a pending charge again until it settles', async () => {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  broker.mockResolvedValueOnce(pending()).mockResolvedValueOnce(settled());
  const result = runCliCapture(['connection', 'cost', id], { env });
  await vi.advanceTimersByTimeAsync(2001);
  expect((await result).stdout).toContain('Cost: $0.16 (final)');
});

test.each([
  [['connection', 'status'], null],
  [['connection', 'status', 'extra'], 1],
  [['connection', 'cost'], 1],
  [['connection', 'cost', id, 'extra'], 1],
])('connection takes an exact argument count (%j)', async (args, code) => {
  const { env } = await connected();
  const reply = await runCliCapture(args, { env });
  expect(reply.code).toBe(code);
  if (code) expect(reply.stderr).toContain('INVALID_ARGS');
});

test('a failed charge read after a confirmed end keeps the release without another stop', async () => {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  broker
    .mockResolvedValueOnce(settled({ status: 'pending' }))
    .mockResolvedValueOnce(Response.json({ error: 'internal' }, { status: 500 }));
  const result = runCliCapture(['disconnect', '--json'], { env });
  await vi.advanceTimersByTimeAsync(2001);
  const reply = await result;
  expect(JSON.parse(reply.stdout).data).toMatchObject({
    released: true,
    charge: { status: 'pending' },
  });
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['DELETE', 'GET']);
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

test('a rolled-back connect reports the charge of the session its cleanup ended', async () => {
  const env = cloudEnv();
  const broker = stubCloudApi();
  broker
    .mockResolvedValueOnce(Response.json({ error: 'invalid_request' }, { status: 400 }))
    .mockResolvedValueOnce(settled());
  const reply = await runCliCapture([...connectArgs], { env });
  expect(JSON.parse(reply.stdout).error.details).toMatchObject({
    cleanup: 'released',
    charge: final,
  });
});

const conflict = () => Response.json({ error: 'session_not_running' }, { status: 409 });

test('a stop conflict keeps its 409 when the session read stays busy without a wait', async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(conflict()).mockResolvedValueOnce(busy('5'));
  vi.stubGlobal('fetch', fetchMock);
  const access = { cloudBaseUrl: 'https://cloud.example', accessToken: 'test-cloud-key' };
  await expect(endCloudSession(access, { id, phase: 'active' })).rejects.toMatchObject({
    details: { status: 409 },
  });
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['DELETE', 'GET']);
});

test('a waiting disconnect keeps the 409 when the session read stays busy', async () => {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  broker.mockImplementation(async (_url, init) =>
    init.method === 'DELETE' ? conflict() : busy('30'),
  );
  const result = runCliCapture(['disconnect', '--json'], { env });
  await vi.advanceTimersByTimeAsync(120_001);
  const reply = await result;
  expect(reply.code).toBe(1);
  expect(JSON.parse(reply.stdout).error.details).toMatchObject({ status: 409 });
  expect(readCloudConnection(locationOf(env))?.id).toBe(id);
});

test('a charge resolved after a pending end is saved before a failed cleanup and reported on retry', async () => {
  const { env, broker } = await connected();
  vi.useFakeTimers();
  broker.mockResolvedValueOnce(settled({ status: 'pending' })).mockResolvedValueOnce(settled());
  const writeFile = fs.writeFileSync;
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, contents, options) => {
    if (typeof contents === 'string' && contents.includes('"phase":"closing"')) {
      throw Object.assign(new Error('fixture closing write failure'), { code: 'EIO' });
    }
    writeFile(file, contents, options);
  });
  const failed = runCliCapture(['disconnect', '--json'], { env });
  await vi.advanceTimersByTimeAsync(2001);
  expect((await failed).code).toBe(1);
  write.mockRestore();
  const retried = await runCliCapture(['disconnect', '--json'], { env });
  expect(JSON.parse(retried.stdout).data).toMatchObject({ released: true, charge: final });
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['DELETE', 'GET']);
});
