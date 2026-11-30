import { afterEach, expect, test, vi } from 'vitest';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import { listCloudVendors } from '../cli/connection/cloud-catalog.ts';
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

test.each([
  { name: 'a gate redirect', status: 307, answer: () => redirect() },
  { name: 'a web page', status: 200, answer: () => page(200) },
  { name: 'a not-found page', status: 404, answer: () => page(404) },
  { name: 'a successful text body', status: 200, answer: () => new Response('welcome') },
])(
  'connect fails after one create when the origin answers with $name',
  async ({ status, answer }) => {
    const env = cloudEnv();
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => answer());
    stubFetchWithReceipts(fetchMock);

    const connect = await runCliCapture([...connectArgs], { env });

    expect(connect.code).toBe(1);
    expect(JSON.parse(connect.stdout).error).toMatchObject({
      message: `https://cloud.example did not answer as the cloud API (HTTP ${status}).`,
      hint: originHint,
      details: { reason, status, cleanup: 'released' },
    });
    expect(fetchMock.mock.calls.map(([url, init]) => [url.pathname, init.method])).toEqual([
      ['/v1/sessions', 'POST'],
    ]);
    expect(fetchMock.mock.calls[0]?.[1].redirect).toBe('manual');
    expect(readCloudConnection(locationOf(env))).toBeNull();
  },
);

test('disconnect keeps the connection when the origin redirects the release', async () => {
  const env = cloudEnv();
  const fetchMock = stubCloudApi();
  expect((await runCliCapture([...connectArgs], { env })).code).toBeNull();
  fetchMock.mockResolvedValueOnce(redirect(302));

  const disconnect = await runCliCapture(['disconnect', '--json'], { env });

  expect(disconnect.code).toBe(1);
  expect(JSON.parse(disconnect.stdout).error).toMatchObject({
    hint: expect.stringContaining('disconnect --forget'),
    details: { reason, status: 302 },
  });
  expect(readCloudConnection(locationOf(env))?.id).toBe(hostedDevice.id);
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

test('a gateway error page is retried, and a later redirect does not prove nothing started', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn().mockResolvedValueOnce(page(502)).mockResolvedValueOnce(redirect());
  vi.stubGlobal('fetch', fetchMock);
  const observeInitialRejection = vi.fn();
  const refused = expect(createWith(observeInitialRejection)).rejects.toMatchObject({
    details: { reason, status: 307 },
  });

  await vi.advanceTimersByTimeAsync(2_000);

  await refused;
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(observeInitialRejection).not.toHaveBeenCalled();
});

test('the vendor catalog reports an origin that serves a web page', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page(200)));

  await expect(listCloudVendors(access.cloudBaseUrl, access.accessToken)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason, origin: access.cloudBaseUrl, status: 200, hint: originHint },
  });
});
