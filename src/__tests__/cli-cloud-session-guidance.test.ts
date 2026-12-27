// Guidance that connect cloud gives when an option or the hosted device leaves it without a way on.

import { afterEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  sessionName,
  stubCloudApi,
  stubFetchWithReceipts,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('an unreachable hosted daemon after connect cloud suggests reconnecting, not daemon flags', async () => {
  const env = cloudEnv();
  stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const result = await runCliCapture(['snapshot', '--json'], {
    env,
    sendToDaemon: async () => {
      throw new AppError('COMMAND_FAILED', 'Remote daemon is unavailable', {
        reason: 'remote_daemon_unavailable',
        dispatched: 'no',
        hint: 'Fix or unset --daemon-base-url.',
      });
    },
  });
  expect(result.code).toBe(1);
  const { details, hint } = JSON.parse(result.stdout).error;
  expect(details.reason).toBe('remote_daemon_unavailable');
  expect(hint).toBe(
    `The hosted device for session ${sessionName} stopped responding. Run agent-device disconnect --session ${sessionName}, then agent-device connect cloud --session ${sessionName} with your original options.`,
  );
  expect(hint).not.toMatch(/daemon-base-url|connect proxy/);
});

test('a refused connect keeps the server hint in front of unconfirmed cleanup guidance', async () => {
  const env = cloudEnv();
  stubFetchWithReceipts(async () =>
    Response.json({ hint: 'Ask an admin to enable cloud sessions.' }, { status: 403 }),
  );
  const connect = await runCliCapture(connectArgs, { env });
  expect(connect.code).toBe(1);
  const { error } = JSON.parse(connect.stdout);
  expect(error.details).toMatchObject({ status: 403, cleanup: 'unconfirmed' });
  expect(error.hint).toMatch(
    /^Ask an admin to enable cloud sessions\. Run agent-device disconnect --session /,
  );
});

test('a rejected --max-minutes prints its typed field and hint', async () => {
  const env = cloudEnv();
  const fetchMock = stubCloudApi();
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: 'invalid_request', field: 'maxMinutes' }, { status: 400 }),
  );
  fetchMock.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
  const refused = await runCliCapture([...connectArgs, '--max-minutes', '2'], { env });
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    code: 'INVALID_ARGS',
    message: 'The cloud session API rejected --max-minutes.',
    hint: expect.stringContaining('--max-minutes 5'),
    details: { status: 400, reason: 'invalid_request', field: 'maxMinutes', cleanup: 'released' },
  });
});

function stubCatalogOffers(offers: Array<{ vendor: string; platform: string }>) {
  const fetchMock = stubCloudApi();
  const sessions = globalThis.fetch;
  const catalogUrls: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname !== '/v1/catalog/view') return await sessions(url, init);
    catalogUrls.push(url.href);
    return Response.json({ version: 1, nodes: [], data: offers });
  });
  return { fetchMock, catalogUrls };
}

test('connect cloud --vendor without --platform books the one platform the vendor offers', async () => {
  const env = cloudEnv();
  const { fetchMock, catalogUrls } = stubCatalogOffers([
    { vendor: 'provider-a', platform: 'ios' },
    { vendor: 'provider-a', platform: 'ios' },
  ]);
  const connect = await runCliCapture(
    ['connect', 'cloud', '--vendor', 'provider-a', '--max-minutes', '5', '--json'],
    { env },
  );
  expect(connect.code, connect.stderr || connect.stdout).toBeNull();
  expect(catalogUrls).toEqual(['https://cloud.example/v1/catalog/view?vendor=provider-a']);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toMatchObject({
    platform: 'ios',
    vendor: 'provider-a',
  });
});

test.each([
  [
    [
      { vendor: 'provider-a', platform: 'ios' },
      { vendor: 'provider-a', platform: 'android' },
    ],
    /offers android, ios/,
  ],
  [
    [
      { vendor: 'provider-a', platform: 'ios' },
      { vendor: 'provider-a', platform: 'android' },
      { vendor: 'provider-a', platform: 'harmonyos' },
    ],
    /offers android, harmonyos, ios/,
  ],
  [[], /lists no offers from vendor provider-a/],
  [
    [{ vendor: 'provider-a', platform: 'webos' }],
    /^Vendor provider-a offers no platform connect cloud can book \(the catalog lists webos\)\. Run agent-device connect cloud list/,
  ],
] as const)(
  'connect cloud --vendor without --platform keeps the refusal for %j',
  async (offers, hint) => {
    const env = cloudEnv();
    const { fetchMock } = stubCatalogOffers([...offers]);
    const connect = await runCliCapture(['connect', 'cloud', '--vendor', 'provider-a', '--json'], {
      env,
    });
    expect(connect.code).toBe(1);
    const { error } = JSON.parse(connect.stdout);
    expect(error.code).toBe('INVALID_ARGS');
    expect(error.message).toBe('connect cloud requires --platform ios, android or harmonyos.');
    expect(error.hint).toMatch(hint);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

// Only a platform that connect cloud can book is inferred, and OpenHarmony gives way to another one.
test.each(['webos', 'harmonyos'])(
  'connect cloud --vendor without --platform prefers ios to %s',
  async (platform) => {
    const env = cloudEnv();
    const { fetchMock } = stubCatalogOffers([
      { vendor: 'provider-a', platform },
      { vendor: 'provider-a', platform: 'ios' },
    ]);
    const connect = await runCliCapture(['connect', 'cloud', '--vendor', 'provider-a', '--json'], {
      env,
    });
    expect(connect.code, connect.stderr || connect.stdout).toBeNull();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toMatchObject({
      platform: 'ios',
    });
  },
);

test('Ctrl-C during the vendor catalog read cancels connect within its budget', async () => {
  // The catalog read runs after sign-in, inside the connect budget and its Ctrl-C scope, so an
  // interrupt aborts the read instead of waiting for it.
  const env = cloudEnv();
  const fetchMock = stubCloudApi();
  const sessions = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname !== '/v1/catalog/view') return await sessions(url, init);
    setTimeout(() => process.emit('SIGINT'), 0);
    return await new Promise<Response>((resolve, reject) => {
      // A read the interrupt does not reach answers late, and the connect goes on to book.
      const late = setTimeout(
        () =>
          resolve(
            Response.json({
              version: 1,
              nodes: [],
              data: [{ vendor: 'provider-a', platform: 'ios' }],
            }),
          ),
        500,
      );
      init.signal?.addEventListener('abort', () => {
        clearTimeout(late);
        reject(init.signal?.reason);
      });
    });
  });
  const connect = await runCliCapture(['connect', 'cloud', '--vendor', 'provider-a', '--json'], {
    env,
  });
  expect(connect.code).toBe(130);
  const { error } = JSON.parse(connect.stdout);
  expect(error.details).toMatchObject({ reason: 'connect_cancelled', stage: 'catalog' });
  expect(fetchMock).not.toHaveBeenCalled();
});
