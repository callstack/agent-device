import { afterEach, expect, test, vi } from 'vitest';
import { fetchCloudCatalogView, renderCloudCatalogView } from './cloud-catalog.ts';

const baseUrl = 'https://cloud.example';
const view = {
  version: 1,
  nodes: [
    { kind: 'heading', text: 'Group A' },
    {
      kind: 'group',
      title: 'Device one',
      children: [
        {
          kind: 'group',
          title: 'Version 2',
          columns: ['offer', 'price'],
          children: [
            { kind: 'row', cells: ['offer-a', '$0.04/min'], book: '--device one --os 2' },
            { kind: 'row', cells: ['offer-long-name', '$0.10/min'], book: '--device one' },
          ],
        },
      ],
    },
    { kind: 'future-kind', text: 'skipped' },
    { kind: 'text', text: 'Closing text.' },
    { kind: 'note', text: 'A note.' },
  ],
  data: [{ any: 'shape' }],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubView(body: unknown) {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(body));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

test('renders every known node kind, aligns rows under columns and skips unknown kinds', () => {
  expect(renderCloudCatalogView(view.nodes).split('\n')).toEqual([
    'Group A',
    'Device one',
    '  Version 2',
    '    offer            price      book',
    '    offer-a          $0.04/min  --device one --os 2',
    '    offer-long-name  $0.10/min  --device one',
    'Closing text.',
    'Note: A note.',
  ]);
});

test('drops malformed nodes and control characters from server text', () => {
  expect(
    renderCloudCatalogView([
      null,
      { kind: 'row', cells: [1, 2] },
      { kind: 'group', title: 'No children' },
      { kind: 'text', text: 'safe\u001b[31m red' },
      { kind: 'row', cells: ['plain'] },
    ]),
  ).toBe('safe[31m red\nplain');
});

test('sends the filters and live flag as query parameters with the API key', async () => {
  const fetchMock = stubView(view);
  const result = await fetchCloudCatalogView(baseUrl, 'example-key', {
    live: true,
    filters: { platform: 'ios', form: undefined, os: 'iOS 27', device: 'phone-one' },
  });
  expect(result).toEqual(view);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url.href).toBe(
    'https://cloud.example/v1/catalog/view?platform=ios&os=iOS+27&device=phone-one&availability=live',
  );
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer example-key');
});

test.each([[[]], [{ version: 1, nodes: [] }], [{ version: '1', nodes: [], data: [] }]])(
  'rejects a response that is not a catalog view: %j',
  async (body) => {
    stubView(body);
    await expect(fetchCloudCatalogView(baseUrl, 'example-key')).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      message: 'Cloud session API returned an invalid catalog view.',
    });
  },
);

test('rejects a view that echoes a credential', async () => {
  stubView({ ...view, data: [{ leaked: 'example-key' }] });
  await expect(fetchCloudCatalogView(baseUrl, 'example-key')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
  });
});

test('reports a rejected request and an unreachable server without raw response text', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('secret upstream detail', { status: 503 })),
  );
  const rejected = await fetchCloudCatalogView(baseUrl, 'example-key').catch(
    (error: Error) => error,
  );
  expect(rejected).toMatchObject({ code: 'COMMAND_FAILED' });
  expect((rejected as Error).message).not.toContain('secret upstream detail');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('connect ECONNREFUSED');
    }),
  );
  await expect(fetchCloudCatalogView(baseUrl, 'example-key')).rejects.toMatchObject({
    message: 'Could not reach the cloud session API.',
  });
});
