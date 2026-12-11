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

test.each(['nodes', 'data'])(
  'rejects deeply nested catalog %s before serialization',
  async (field) => {
    const nested = '['.repeat(10_000) + '0' + ']'.repeat(10_000);
    const nodes = field === 'nodes' ? nested : '[]';
    const data = field === 'data' ? nested : '[]';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(`{"version":1,"nodes":${nodes},"data":${data}}`)),
    );
    await expect(fetchCloudCatalogView(baseUrl, 'example-key')).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      message: 'Cloud session API returned an invalid catalog view.',
    });
  },
);

test('rejects an oversized catalog response', async () => {
  stubView({ version: 1, nodes: [], data: ['x'.repeat(2 * 1024 * 1024)] });
  await expect(fetchCloudCatalogView(baseUrl, 'example-key')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { tooLarge: true },
  });
});

test('rejects a table whose column padding would exceed the display limit', () => {
  const label = 'x'.repeat(64 * 1024);
  const rows = Array.from({ length: 64 }, () => ({ kind: 'row', cells: ['a', 'b'] }));
  expect(() => renderCloudCatalogView([{ kind: 'row', cells: [label, 'b'] }, ...rows])).toThrow(
    'Cloud catalog display exceeds the output limit.',
  );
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

function offerGroup(...children: unknown[]) {
  return [{ kind: 'group', title: 'Device', columns: ['offer', 'price'], children }];
}

test('places every book hint under the book heading, after the group data columns', () => {
  expect(
    renderCloudCatalogView(
      offerGroup(
        { kind: 'row', cells: ['a'], book: '--platform ios' },
        { kind: 'row', cells: ['bb', '$1'], book: '--platform android' },
      ),
    ).split('\n'),
  ).toEqual([
    'Device',
    '  offer  price  book',
    '  a             --platform ios',
    '  bb     $1     --platform android',
  ]);
});

test('keeps one table when a skipped node sits between rows', () => {
  const rows = offerGroup(
    { kind: 'row', cells: ['a', '$1'] },
    { kind: 'future-kind' },
    { kind: 'group', title: 'No children' },
    { kind: 'row', cells: ['bbbb', '$2'] },
  );
  expect(renderCloudCatalogView(rows).split('\n')).toEqual([
    'Device',
    '  offer  price',
    '  a      $1',
    '  bbbb   $2',
  ]);
});

// Matched by code and exact message, not `AppError`: importing the error class would put this
// file in the kernel-errors mutation scope, which sits at its test-file budget.
const INVALID_CATALOG_VIEW = expect.objectContaining({
  code: 'COMMAND_FAILED',
  message: 'Cloud session API returned an invalid catalog view.',
});

test('rejects a book hint with a control character instead of joining its arguments', () => {
  const rows = offerGroup({ kind: 'row', cells: ['a'], book: '--platform\tios' });
  expect(() => renderCloudCatalogView(rows)).toThrow(INVALID_CATALOG_VIEW);
});

test('charges the untrimmed cost of a wide table to the output limit before building it', () => {
  const rows = offerGroup(
    { kind: 'row', cells: ['x'.repeat(1_000_000), 'y'] },
    ...Array.from({ length: 50 }, () => ({ kind: 'row', cells: ['', 'y'] })),
  );
  expect(() => renderCloudCatalogView(rows)).toThrow(/output limit/);
  const empty = offerGroup(
    { kind: 'row', cells: ['x'.repeat(1_000_000), ''] },
    ...Array.from({ length: 50 }, () => ({ kind: 'row', cells: ['', ''] })),
  );
  expect(renderCloudCatalogView(empty).length).toBeLessThan(2_100_000);
});

test.each(['\t', '\n', ' \t ', '--platform\nios'])(
  'rejects the control-character book hint %j',
  (book) => {
    expect(() => renderCloudCatalogView(offerGroup({ kind: 'row', cells: ['a'], book }))).toThrow(
      INVALID_CATALOG_VIEW,
    );
  },
);

test('treats a blank book hint without control characters as absent', () => {
  expect(renderCloudCatalogView(offerGroup({ kind: 'row', cells: ['a'], book: '  ' }))).toBe(
    'Device\n  offer  price\n  a',
  );
});
