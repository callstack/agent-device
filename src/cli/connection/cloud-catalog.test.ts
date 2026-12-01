import { afterEach, expect, test, vi } from 'vitest';
import { listCloudVendors } from './cloud-catalog.ts';
import { formatCloudVendorRow } from './cloud-catalog-devices.ts';

const baseUrl = 'https://cloud.example';
const legacyRow = {
  vendor: 'provider-b',
  platform: 'android',
  usdPerMinute: 0.04,
  capabilities: ['adb'],
  viewer: true,
  available: true,
  catalogVersion: 3,
  maxMinutes: 115,
};
const checkedAt = '2026-11-22T12:00:00.000Z';
const liveAvailability = {
  state: 'unavailable',
  reason: 'sessions_paused',
  checkedAt,
  scope: 'broker_vendor',
} as const;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function stubVendors(body: unknown) {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(body));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function requestOf(fetchMock: ReturnType<typeof stubVendors>) {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  return { url, init, headers: new Headers(init.headers) };
}

test('a static listing returns older-server rows unchanged and sends the API key', async () => {
  const fetchMock = stubVendors([legacyRow]);
  expect(await listCloudVendors(baseUrl, 'example-key')).toEqual([legacyRow]);
  const { url, init, headers } = requestOf(fetchMock);
  expect(url.href).toBe('https://cloud.example/v1/vendors');
  expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
  expect(headers.get('authorization')).toBe('Bearer example-key');
});

test('a static listing reads the optional price and minimum fields and keeps unknown fields', async () => {
  const row = { ...legacyRow, usdMicrosPerMinute: '40000', minMinutes: 5, future: { a: 1 } };
  stubVendors([row]);
  expect(await listCloudVendors(baseUrl, 'example-key')).toEqual([row]);
});

test('a price in micro-USD may be as wide as the widest --max-usd cap', async () => {
  const row = { ...legacyRow, usdMicrosPerMinute: '9999999999999999999' };
  stubVendors([row]);
  expect(await listCloudVendors(baseUrl, 'example-key')).toEqual([row]);
});

test.each([
  ['a non-array body', { vendors: [] }],
  ['a row without a vendor', [{ ...legacyRow, vendor: '' }]],
  ['a fractional price in micro-USD', [{ ...legacyRow, usdMicrosPerMinute: '0.04' }]],
  ['a numeric price in micro-USD', [{ ...legacyRow, usdMicrosPerMinute: 40000 }]],
  ['a signed price in micro-USD', [{ ...legacyRow, usdMicrosPerMinute: '-1' }]],
  ['a zero minimum', [{ ...legacyRow, minMinutes: 0 }]],
  ['a fractional minimum', [{ ...legacyRow, minMinutes: 2.5 }]],
  ['a text minimum', [{ ...legacyRow, minMinutes: '5' }]],
])('rejects %s as an invalid vendor list', async (_name, body) => {
  stubVendors(body);
  await expect(listCloudVendors(baseUrl, 'example-key')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Cloud session API returned an invalid vendor list.',
  });
});

test('a live listing asks for fresh availability with the API key and returns the signal', async () => {
  const fetchMock = stubVendors([{ ...legacyRow, availability: liveAvailability }]);
  const rows = await listCloudVendors(baseUrl, 'example-key', { live: true });
  expect(rows).toEqual([{ ...legacyRow, availability: liveAvailability }]);
  const { url, init, headers } = requestOf(fetchMock);
  expect(url.href).toBe('https://cloud.example/v1/vendors?availability=live');
  expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
  expect(headers.get('authorization')).toBe('Bearer example-key');
});

test('a live listing marks rows from a server without the signal as unknown', async () => {
  vi.setSystemTime(new Date('2026-11-22T12:30:00.000Z'));
  stubVendors([legacyRow, { ...legacyRow, platform: 'ios', availability: liveAvailability }]);
  const rows = await listCloudVendors(baseUrl, 'example-key', { live: true });
  expect(rows[0]!.availability).toEqual({
    state: 'unknown',
    reason: 'live_availability_unsupported',
    checkedAt: '2026-11-22T12:30:00.000Z',
    scope: 'broker_vendor',
  });
  expect(rows[1]!.availability).toEqual(liveAvailability);
  expect(rows[0]).toMatchObject(legacyRow);
});

test('a static listing leaves a row without availability alone', async () => {
  stubVendors([legacyRow]);
  const [row] = await listCloudVendors(baseUrl, 'example-key', { live: false });
  expect(row).not.toHaveProperty('availability');
});

test.each([
  ['an unknown state', { ...liveAvailability, state: 'busy' }],
  ['an unknown reason', { ...liveAvailability, reason: 'on_fire' }],
  ['a non-vendor scope', { ...liveAvailability, scope: 'model' }],
  ['a missing timestamp', { state: 'available', scope: 'broker_vendor' }],
  ['an unparseable timestamp', { ...liveAvailability, checkedAt: 'yesterday' }],
  ['a non-object signal', 'available'],
])('a live listing rejects %s', async (_name, availability) => {
  stubVendors([{ ...legacyRow, availability }]);
  await expect(listCloudVendors(baseUrl, 'example-key', { live: true })).rejects.toMatchObject({
    message: 'Cloud session API returned an invalid vendor list.',
  });
});

test('a live listing keeps an available signal that carries no reason', async () => {
  const availability = { state: 'available', checkedAt, scope: 'broker_vendor' } as const;
  stubVendors([{ ...legacyRow, availability }]);
  const [row] = await listCloudVendors(baseUrl, 'example-key', { live: true });
  expect(row!.availability).toEqual(availability);
});

test('reports a rejected request and an unreachable server without raw response text', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('secret upstream detail', { status: 503 })),
  );
  const rejected = await listCloudVendors(baseUrl, 'example-key', { live: true }).catch(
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
  await expect(listCloudVendors(baseUrl, 'example-key')).rejects.toMatchObject({
    message: 'Could not reach the cloud session API.',
  });
});

test('text rows keep the legacy shape and add the minimum and live availability when present', () => {
  expect(formatCloudVendorRow(legacyRow)).toBe(
    'provider-b android  $0.04/min  capabilities: adb  live view: yes  available: yes',
  );
  expect(
    formatCloudVendorRow({
      ...legacyRow,
      minMinutes: 5,
      available: false,
      availability: liveAvailability,
    }),
  ).toBe(
    'provider-b android  $0.04/min  minimum: 5 min  capabilities: adb  live view: yes  available: no  availability: unavailable (sessions_paused)',
  );
  expect(
    formatCloudVendorRow({
      ...legacyRow,
      availability: { state: 'available', checkedAt, scope: 'broker_vendor' },
    }),
  ).toMatch(/ {2}availability: available$/);
});

test('device offers group across vendors and filters retain matching model data', async () => {
  const { filterCatalog, formatCatalog } = await import('./cloud-catalog-devices.ts');
  const phone = { id: 'phone-1', name: 'Phone One', form: 'phone', os: [{ name: 'Android 15' }] };
  const tablet = {
    id: 'tablet-1',
    name: 'Tablet One',
    form: 'tablet',
    os: [{ name: 'Android 14' }],
  };
  const rows = [
    {
      ...legacyRow,
      devices: [phone, tablet],
      stats: { connectSecondsP50: 12 },
      traits: { isolation: 'dedicated' },
      usdPerMinute: 0.0123,
    },
    { ...legacyRow, vendor: 'provider-c', models: [phone], minMinutes: 5 },
  ];
  stubVendors(rows);
  const catalog = await listCloudVendors(baseUrl, 'example-key');
  expect(filterCatalog(catalog, {})).toEqual(rows);
  const text = formatCatalog(catalog);
  expect(text.match(/Phone One \(phone-1, phone, android\)/g)).toHaveLength(1);
  expect(text).toContain('OS: Android 15');
  expect(text).toContain(
    'provider-b  OS: Android 15  $0.0123/min  typical connect: 12 s  isolation: dedicated',
  );
  expect(text).toContain('provider-c  OS: Android 15  $0.04/min  minimum: 5 min');
  expect(filterCatalog(catalog, { platform: 'ios' })).toEqual([]);
  expect(filterCatalog(catalog, { form: 'tablet' })).toEqual([{ ...rows[0], devices: [tablet] }]);
  expect(filterCatalog(catalog, { device: 'phone-1' })).toHaveLength(2);
  expect(filterCatalog(catalog, { os: '15' })).toHaveLength(2);
  expect(
    filterCatalog([{ ...legacyRow, os: [{ name: 'Android 15.1' }] }], { os: '15.1' }),
  ).toHaveLength(1);
  expect(
    filterCatalog(catalog, {
      platform: 'android',
      form: 'phone',
      device: 'phone-1',
      os: 'Android 15',
    }),
  ).toEqual([{ ...rows[0], devices: [phone] }, rows[1]]);
  expect(formatCatalog([legacyRow])).toBe(formatCloudVendorRow(legacyRow));
});

test('ignores malformed presentation fields without changing the catalog', async () => {
  const row = {
    ...legacyRow,
    devices: [
      { id: 'x', name: 'Fold', form: 'foldable' },
      { id: 'y', name: 'Good\nName', form: 'phone', os: [{ name: 'Android 15' }] },
    ],
    stats: { connectSecondsP50: null },
  };
  stubVendors([row]);
  const catalog = await listCloudVendors(baseUrl, 'example-key');
  expect(catalog).toEqual([row]);
  const { formatCatalog } = await import('./cloud-catalog-devices.ts');
  const output = formatCatalog(catalog);
  expect(output).toContain(String.raw`Good\nName`);
  expect(output).not.toContain('Fold');
  expect(output).not.toContain('typical connect');
});

test('groups by platform and model id and shows each offer OS', async () => {
  const { filterCatalog, formatCatalog } = await import('./cloud-catalog-devices.ts');
  const model = (name: string, os: string[]) => ({
    id: 'shared',
    name,
    form: 'phone',
    os: os.map((name) => ({ name })),
  });
  const rows = [
    {
      ...legacyRow,
      platform: 'ios',
      vendor: 'a',
      devices: [model('First', ['iOS 27 beta', 'iOS 26'])],
    },
    { ...legacyRow, platform: 'ios', vendor: 'b', devices: [model('Second', ['iOS 26'])] },
    { ...legacyRow, platform: 'android', vendor: 'c', devices: [model('Android', ['Android 27'])] },
  ];
  const output = formatCatalog(rows);
  expect(output).toContain('First (shared, phone, ios)');
  expect(output).not.toContain('Second (');
  expect(output).toContain('Android (shared, phone, android)');
  expect(output).toContain('a  OS: iOS 27 beta, iOS 26');
  expect(output).toContain('b  OS: iOS 26');
  for (const os of ['27', 'iOS 27', 'iOS 27 beta']) {
    const filtered = filterCatalog(rows, { os });
    const text = formatCatalog(filtered, { os });
    expect(text).toContain('iOS 27 beta');
    expect(text).not.toContain('iOS 26');
    if (os.startsWith('iOS')) expect(text).not.toContain('Android 27');
  }
});

test('matches numeric-only OS names using the row platform', async () => {
  const { filterCatalog, formatCatalog } = await import('./cloud-catalog-devices.ts');
  const row = {
    ...legacyRow,
    platform: 'ios',
    devices: [{ id: 'one', name: 'One', form: 'phone', os: [{ name: '27.1' }] }],
  };
  for (const os of ['iOS 27', '27']) {
    const filtered = filterCatalog([row], { os });
    expect(filtered).toHaveLength(1);
    expect(formatCatalog(filtered, { os })).toContain('OS: 27.1');
  }
  expect(filterCatalog([row], { os: 'Android 27' })).toEqual([]);
});

test('merges versions for the same model across both catalog fields', async () => {
  const { formatCatalog } = await import('./cloud-catalog-devices.ts');
  const model = { id: 'one', name: 'One', form: 'phone' };
  const row = {
    ...legacyRow,
    devices: [{ ...model, os: [{ name: 'Android 15' }] }],
    models: [{ ...model, os: [{ name: 'Android 14' }, { name: 'Android 15' }] }],
  };
  const output = formatCatalog([row]);
  expect(output.match(/provider-b {2}OS:/g)).toHaveLength(1);
  expect(output).toContain('OS: Android 15, Android 14');
});

test('shows the booking vendor id and capabilities next to the display name', async () => {
  const { formatCatalog } = await import('./cloud-catalog-devices.ts');
  const row = {
    ...legacyRow,
    vendor: 'actual-vendor',
    displayName: 'Friendly Vendor',
    capabilities: ['adb', 'viewer'],
    devices: [{ id: 'one', name: 'One', form: 'phone' }],
  };
  const output = formatCatalog([row]);
  expect(output).toContain('Friendly Vendor (actual-vendor)');
  expect(output).toContain('capabilities: adb, viewer');
});
