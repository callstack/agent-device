import { afterEach, expect, test, vi } from 'vitest';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import { postCloudAuthJson } from '../cli/cloud-auth-request.ts';
import { fetchCloudCatalogView } from '../cli/connection/cloud-catalog.ts';
import {
  createCloudSession,
  readCloudSessionRequest,
} from '../cli/connection/cloud-session-api.ts';
import {
  HOSTED_CONNECT_BUDGET_MS,
  startConnectBudget,
} from '../cli/connection/hosted-readiness.ts';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  stubCloudApi,
  stubFetchWithReceipts,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const redirect = (status = 307) =>
  new Response(null, { status, headers: { location: '/unlock?next=%2Fv1%2Fsessions' } });
const page = (status: number) =>
  new Response('<!doctype html><title>Sign in</title>', {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

const reason = 'cloud_api_unexpected_answer';
const originHint = expect.stringContaining('AGENT_DEVICE_CLOUD_BASE_URL');

const calls = (fetchMock: { mock: { calls: [URL, RequestInit][] } }) =>
  fetchMock.mock.calls.map(([url, init]) => `${init.method} ${url.pathname}`);
const sessionPath = `/v1/sessions/${hostedDevice.id}`;
const garbled = () =>
  new Response('{"id":', { status: 201, headers: { 'content-type': 'application/json' } });

const badAnswers = [
  { name: 'a gate redirect', status: 307, answer: () => redirect() },
  { name: 'a web page', status: 200, answer: () => page(200) },
  { name: 'a not-found page', status: 404, answer: () => page(404) },
  { name: 'malformed JSON', status: 201, answer: garbled },
];

test.each(badAnswers)(
  'connect fails after one create and stays unconfirmed when the origin answers with $name',
  async ({ status, answer }) => {
    const env = cloudEnv();
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => answer());
    stubFetchWithReceipts(fetchMock);

    const connect = await runCliCapture([...connectArgs], { env });

    expect(connect.code).toBe(1);
    const { error } = JSON.parse(connect.stdout);
    expect(error).toMatchObject({
      message: `https://cloud.example did not answer as the cloud API (HTTP ${status}).`,
      details: { reason, status, cleanup: 'unconfirmed' },
    });
    expect(error.hint).toContain('AGENT_DEVICE_CLOUD_BASE_URL');
    expect(error.hint).toContain('run connect again');
    expect(calls(fetchMock)).toEqual(['POST /v1/sessions', 'GET /v1/sessions']);
    expect(fetchMock.mock.calls[0]?.[1].redirect).toBe('manual');
    expect(readCloudConnection(locationOf(env))?.phase).toBe('closing');
  },
);

test.each([
  {
    name: 'ends the session the lookup finds',
    answers: [
      page(200),
      Response.json({ id: hostedDevice.id, state: 'running' }),
      new Response(null, { status: 204 }),
    ],
    requests: ['POST /v1/sessions', 'GET /v1/sessions', `DELETE ${sessionPath}`],
  },
  {
    name: 'accepts the lookup that finds no session',
    answers: [garbled(), Response.json({ error: 'not_found' }, { status: 404 })],
    requests: ['POST /v1/sessions', 'GET /v1/sessions'],
  },
])('after a replaced create answer, connect $name', async ({ answers, requests }) => {
  const env = cloudEnv();
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => answers.shift()!);
  stubFetchWithReceipts(fetchMock);

  const connect = await runCliCapture([...connectArgs], { env });

  expect(JSON.parse(connect.stdout).error.details).toMatchObject({ reason, cleanup: 'released' });
  expect(calls(fetchMock)).toEqual(requests);
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

const settled = { id: hostedDevice.id, state: 'settled', billedSeconds: 1 };

test.each([
  { name: 'a text body', answer: () => new Response('welcome') },
  { name: 'a web page', answer: () => page(200) },
  { name: 'an empty 200', answer: () => new Response(null) },
  { name: 'another session', answer: () => Response.json({ ...settled, id: 'other' }) },
  { name: 'a session still ending', answer: () => Response.json({ ...settled, state: 'ending' }) },
  { name: 'a gate redirect', answer: () => redirect(302) },
])(
  'disconnect keeps the connection when the release is answered with $name',
  async ({ answer }) => {
    const env = cloudEnv();
    const fetchMock = stubCloudApi();
    expect((await runCliCapture([...connectArgs], { env })).code).toBeNull();
    fetchMock.mockResolvedValueOnce(answer());

    const disconnect = await runCliCapture(['disconnect', '--json'], { env });

    expect(disconnect.code).toBe(1);
    const { error } = JSON.parse(disconnect.stdout);
    expect(error.details).toMatchObject({ reason });
    expect(error.hint).toContain('disconnect --forget');
    // A recorded release would move the record to closing or remove it.
    expect(readCloudConnection(locationOf(env))).toMatchObject({
      id: hostedDevice.id,
      phase: 'committed',
    });
  },
);

test.each([
  { name: 'an empty 202', answer: () => new Response(null, { status: 202 }) },
  { name: 'an empty 204', answer: () => new Response(null, { status: 204 }) },
  { name: 'a settled session', answer: () => Response.json(settled) },
])('disconnect records the release answered with $name', async ({ answer }) => {
  const env = cloudEnv();
  const fetchMock = stubCloudApi();
  expect((await runCliCapture([...connectArgs], { env })).code).toBeNull();
  fetchMock.mockResolvedValueOnce(answer());

  const disconnect = await runCliCapture(['disconnect', '--json'], { env });

  expect(disconnect.code, disconnect.stdout).toBeNull();
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

const access = { cloudBaseUrl: 'https://cloud.example', accessToken: 'test-cloud-key' };

function createWith(observeInitialRejection: () => void) {
  return createCloudSession(
    access,
    readCloudSessionRequest({ json: false, help: false, version: false, platform: 'ios' }),
    { key: 'cloud-key', observeId: () => undefined, observeInitialRejection },
    startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS }),
  );
}

test.each(badAnswers)(
  'a first create answered with $name is not an initial rejection',
  async ({ status, answer }) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(answer()));
    const observeInitialRejection = vi.fn();

    await expect(createWith(observeInitialRejection)).rejects.toMatchObject({
      details: { reason, status },
    });
    expect(observeInitialRejection).not.toHaveBeenCalled();
  },
);

test('a gateway error page is retried until the origin redirects', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn().mockResolvedValueOnce(page(502)).mockResolvedValueOnce(redirect());
  vi.stubGlobal('fetch', fetchMock);
  const refused = expect(createWith(vi.fn())).rejects.toMatchObject({
    details: { reason, status: 307 },
  });

  await vi.advanceTimersByTimeAsync(2_000);

  await refused;
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test.each([401, 404])('sign-in reports a %i web page as not the cloud API', async (status) => {
  await expect(
    postCloudAuthJson({
      baseUrl: access.cloudBaseUrl,
      pathName: '/api/control-plane/device-auth/start',
      body: {},
      fetchImpl: async () => page(status),
    }),
  ).rejects.toMatchObject({ details: { reason, origin: access.cloudBaseUrl, status } });
});

test('the catalog view reports an origin that serves a web page', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page(200)));

  await expect(
    fetchCloudCatalogView(access.cloudBaseUrl, access.accessToken),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason, origin: access.cloudBaseUrl, status: 200, hint: originHint },
  });
});
