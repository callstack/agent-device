import { afterEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { DEFAULT_CLOUD_BASE_URL, writeCliSession } from '../cli/auth-session.ts';
import { runCliCapture } from './cli-capture.ts';

vi.mock('@agent-device/plugins/store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agent-device/plugins/store')>();
  return { ...original, storePluginCandidates: vi.fn(original.storePluginCandidates) };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const emptyView = { version: 1, nodes: [], data: [] };

test('catalog ignores ambient daemon settings and requires cloud authentication', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(['connect', 'list', '--json'], {
    env: { AGENT_DEVICE_DAEMON_BASE_URL: 'https://daemon.example' },
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: 'UNAUTHORIZED',
    details: { reason: 'cloud_api_key_required' },
  });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result.calls).toEqual([]);
});

test.each([DEFAULT_CLOUD_BASE_URL, 'https://issuer.example'])(
  'catalog exchanges a stored session with its issuer %s for account access',
  async (issuer) => {
    const stateDir = storeSession(issuer);
    const fetchMock = vi.fn(async (url: URL, _init: RequestInit) =>
      url.pathname.endsWith('/refresh')
        ? Response.json({ accessToken: 'catalog-access-key' })
        : Response.json(emptyView),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await runCliCapture(['connect', 'list', '--json'], {
      env: {
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_BASE_URL: 'https://daemon.example',
        AGENT_DEVICE_SESSION: 'other-session',
        AGENT_DEVICE_TARGET: 'tablet',
      },
    });
    expect(result.code).toBeNull();
    expect(JSON.parse(result.stdout).data).toEqual([]);
    expect(fetchMock.mock.calls.map(([url]) => url.href)).toEqual([
      `${issuer}/api/control-plane/cli-session/refresh`,
      `${issuer}/v1/catalog/view`,
    ]);
    const [, refresh] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(refresh.body))).toEqual({
      refreshCredential: 'catalog-refresh-key',
      acceptsRotatedRefreshCredential: true,
    });
    const [, list] = fetchMock.mock.calls[1]!;
    expect(new Headers(list.headers).get('authorization')).toBe('Bearer catalog-access-key');
  },
);

test.each(['user config', 'configured file', 'explicit config'])(
  'catalog reads an issuer-bound login from %s stateDir',
  async (source) => {
    const issuer = 'https://issuer.example';
    const stateDir = storeSession(issuer);
    const home = mkdtempForTestSync('agent-device-catalog-config-');
    const config = path.join(home, source === 'user config' ? 'config.json' : 'operator.json');
    fs.writeFileSync(
      config,
      JSON.stringify({ stateDir, daemonAuthToken: 'private-daemon-fixture-key' }),
    );
    const args = ['connect', 'list', '--json'];
    const env: Record<string, string> = { AGENT_DEVICE_HOME: home };
    if (source === 'configured file') env.AGENT_DEVICE_CONFIG = config;
    if (source === 'explicit config') args.push('--config', config);
    const rows = [{ device: 'test-device' }];
    const fetchMock = vi.fn(async (url: URL, _init: RequestInit) =>
      url.pathname.endsWith('/refresh')
        ? Response.json({ accessToken: 'catalog-access-key' })
        : Response.json({ ...emptyView, data: rows }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await runCliCapture(args, { env });

    expect(result.code, result.stdout + result.stderr).toBeNull();
    expect(JSON.parse(result.stdout).data).toEqual(rows);
    expect(result.calls).toEqual([]);
    expect(fetchMock.mock.calls.map(([url]) => url.href)).toEqual([
      `${issuer}/api/control-plane/cli-session/refresh`,
      `${issuer}/v1/catalog/view`,
    ]);
    expect(new Headers(fetchMock.mock.calls[1]![1].headers).get('authorization')).toBe(
      'Bearer catalog-access-key',
    );
  },
);

test.each([
  ['http://issuer.example', undefined, 'insecure_credential_transport'],
  ['https://issuer.example', 'invalid origin secret', 'cloud_invalid_origin'],
  ['https://issuer.example', 'https://elsewhere.example', 'cloud_login_origin_mismatch'],
])(
  'catalog rejects stored origin %s with override %s before fetching',
  async (issuer, override, reason) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await runCliCapture(['connect', 'list', '--json'], {
      env: {
        AGENT_DEVICE_STATE_DIR: storeSession(issuer),
        AGENT_DEVICE_CLOUD_BASE_URL: override,
      },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.details.reason).toBe(reason);
    expect(result.stdout + result.stderr).not.toContain('invalid origin secret');
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

function storeSession(cloudBaseUrl: string): string {
  const stateDir = mkdtempForTestSync('agent-device-catalog-session-');
  writeCliSession({
    stateDir,
    session: {
      version: 2,
      id: 'catalog-session',
      cloudBaseUrl,
      createdAt: '2026-01-01T00:00:00.000Z',
      refreshCredential: 'catalog-refresh-key',
    },
  });
  return stateDir;
}

test('renders the cloud catalog view in text, prints its data as JSON and sends the filters', async () => {
  const view = {
    version: 1,
    nodes: [
      { kind: 'heading', text: 'Group A' },
      {
        kind: 'group',
        title: 'Device one',
        columns: ['offer', 'price'],
        children: [{ kind: 'row', cells: ['offer-a', '$0.03/min'], book: '--device one' }],
      },
      { kind: 'note', text: 'Server note.' },
    ],
    data: [{ device: 'one', offer: 'offer-a' }],
  };
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(view));
  vi.stubGlobal('fetch', fetchMock);
  const env = {
    AGENT_DEVICE_CLOUD_BASE_URL: 'https://cloud.example',
    AGENT_DEVICE_CLOUD_API_KEY: 'cloud-api-test-key',
    AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'https://cloud.example',
  };
  const options = { env, stateDirPrefix: 'agent-device-cloud-catalog-' };
  const human = await runCliCapture(['connect', 'list'], options);
  expect(human.code, human.stderr || human.stdout).toBeNull();
  expect(human.stdout.trim().split('\n')).toEqual([
    'Group A',
    'Device one',
    '  offer    price      book',
    '  offer-a  $0.03/min  --device one',
    'Note: Server note.',
  ]);
  expect(human.calls).toEqual([]);
  const json = await runCliCapture(
    [
      'connect',
      'cloud',
      'list',
      '--platform',
      'ios',
      '--form',
      'phone',
      '--device',
      'iphone-17',
      '--os',
      'iOS 26',
      '--live',
      '--json',
    ],
    options,
  );
  expect(json.code, json.stderr || json.stdout).toBeNull();
  expect(JSON.parse(json.stdout).data).toEqual(view.data);
  expect(fetchMock.mock.calls.map(([url]) => url.href)).toEqual([
    'https://cloud.example/v1/catalog/view',
    'https://cloud.example/v1/catalog/view?platform=ios&form=phone&os=iOS+26&device=iphone-17&availability=live',
  ]);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer cloud-api-test-key');
  }
  const invalid = await runCliCapture(['connect', 'list', '--max-minutes', '20'], options);
  expect(invalid.code).toBe(1);
  expect(invalid.stderr).toContain('--max-minutes is unavailable for a catalog listing');
  for (const flag of [['--live'], ['--form', 'phone']]) {
    const refused = await runCliCapture(
      ['connect', 'cloud', '--platform', 'ios', ...flag],
      options,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`${flag[0]} requires a catalog listing`);
  }
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('catalog sends --vendor to the service as a filter, with and without --json', async () => {
  const view = {
    version: 1,
    nodes: [
      {
        kind: 'group',
        title: 'Device one',
        columns: ['offer'],
        children: [{ kind: 'row', cells: ['offer-a'], book: '--device one --vendor vendor-a' }],
      },
    ],
    data: [{ device: 'one', vendor: 'vendor-a' }],
  };
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(view));
  vi.stubGlobal('fetch', fetchMock);
  const options = {
    env: { AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key' },
    stateDirPrefix: 'agent-device-cloud-catalog-vendor-',
  };

  const human = await runCliCapture(
    ['connect', 'cloud', 'list', '--platform', 'ios', '--vendor', 'vendor-a'],
    options,
  );
  const json = await runCliCapture(['connect', 'list', '--vendor', 'vendor-a', '--json'], options);

  expect(human.code, human.stderr || human.stdout).toBeNull();
  expect(human.stdout.trim().split('\n')).toEqual([
    'Device one',
    '  offer    book',
    '  offer-a  --device one --vendor vendor-a',
  ]);
  expect(json.code, json.stderr || json.stdout).toBeNull();
  expect(JSON.parse(json.stdout).data).toEqual(view.data);
  expect(fetchMock.mock.calls.map(([url]) => url.search)).toEqual([
    '?platform=ios&vendor=vendor-a',
    '?vendor=vendor-a',
  ]);
});

test('catalog applies configured filters and gives explicit CLI filters precedence', async () => {
  const config = path.join(mkdtempForTestSync('agent-device-catalog-filters-'), 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({ platform: 'android', device: 'tablet', osVersion: '14' }),
  );
  const fetchMock = vi.fn(async (_url: URL) => Response.json(emptyView));
  vi.stubGlobal('fetch', fetchMock);
  const env = {
    AGENT_DEVICE_CONFIG: config,
    AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key',
    AGENT_DEVICE_PLATFORM: 'ios',
  };

  const result = await runCliCapture(['connect', 'cloud', 'list', '--device', 'tv'], { env });

  expect(result.code, result.stdout + result.stderr).toBeNull();
  expect(fetchMock.mock.calls[0]?.[0].search).toBe('?platform=android&os=14&device=tv');
  expect(result.stdout).toBe('No cloud catalog offers to display.\n');
});

test.each(['environment', 'device pin'])('catalog ignores a selector from %s', async (source) => {
  const home = mkdtempForTestSync('agent-device-catalog-selector-');
  const env = {
    AGENT_DEVICE_HOME: home,
    AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key',
    ...(source === 'environment' && { AGENT_DEVICE_PLATFORM: 'android' }),
  };
  if (source === 'device pin') {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ devicePin: { platform: 'android', device: 'tablet' } }),
    );
  }
  const fetchMock = vi.fn(async (_url: URL) => Response.json(emptyView));
  vi.stubGlobal('fetch', fetchMock);

  const all = await runCliCapture(['connect', 'cloud', 'list'], { env });
  const filtered = await runCliCapture(['connect', 'cloud', 'list', '--platform', 'ios'], { env });

  expect(all.code, all.stderr).toBeNull();
  expect(filtered.code, filtered.stderr).toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => url.search)).toEqual(['', '?platform=ios']);
});

test('an ambient self-hosted token does not hide a stored default-cloud login', async () => {
  const stateDir = storeSession(DEFAULT_CLOUD_BASE_URL);
  const fetchMock = vi.fn(async (url: URL, _init: RequestInit) =>
    url.pathname.endsWith('/refresh')
      ? Response.json({ accessToken: 'fixture-account-token' })
      : Response.json(emptyView),
  );
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(['connect', 'list', '--json'], {
    env: {
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'self-hosted-daemon-token',
    },
  });
  expect(result.code).toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => url.pathname)).toEqual([
    '/api/control-plane/cli-session/refresh',
    '/v1/catalog/view',
  ]);
  expect(new Headers(fetchMock.mock.calls[1]?.[1].headers).get('authorization')).toBe(
    'Bearer fixture-account-token',
  );
});

test('custom catalogs never receive an ambient daemon credential', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(['connect', 'cloud', 'list', '--json'], {
    env: {
      AGENT_DEVICE_CLOUD_BASE_URL: 'https://catalog.example',
      AGENT_DEVICE_DAEMON_BASE_URL: 'https://daemon.example',
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'daemon-fixture-key',
    },
    stateDirPrefix: 'ignored-daemon-credential-',
  });
  expect(JSON.parse(result.stdout).error.details.reason).toBe('cloud_api_key_required');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('reports an invalid catalog key origin without offering a login or sending a request', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(['connect', 'cloud', 'list', '--json'], {
    env: {
      AGENT_DEVICE_STATE_DIR: mkdtempForTestSync('cloud-catalog-key-origin-'),
      AGENT_DEVICE_CLOUD_API_KEY: 'test-catalog-key',
      AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'ftp://untrusted.example/',
    },
  });
  const { error } = JSON.parse(result.stdout);
  expect(error).toMatchObject({
    code: 'INVALID_ARGS',
    message: 'Invalid AGENT_DEVICE_CLOUD_API_KEY_ORIGIN.',
  });
  expect(error.hint).not.toContain('auth login');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a catalog API key cannot be used with a different API origin', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(['connect', 'list', '--json'], {
    env: {
      AGENT_DEVICE_CLOUD_BASE_URL: 'https://catalog.example',
      AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: 'https://issuer.example',
      AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key',
    },
  });
  expect(JSON.parse(result.stdout).error.details.reason).toBe('cloud_catalog_key_origin_mismatch');
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([302, 307, 308])(
  'catalog refresh refuses its first same-origin redirect (%i)',
  async (status) => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) =>
        new Response(null, { status, headers: { location: '/security-fixture' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await runCliCapture(['connect', 'cloud', 'list', '--json'], {
      env: { AGENT_DEVICE_STATE_DIR: storeSession('https://issuer.example') },
    });
    expect(JSON.parse(result.stdout).error.details.reason).toBe('cloud_auth_redirect_refused');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0].pathname).toBe('/api/control-plane/cli-session/refresh');
  },
);

test.each([
  ['json', 'catalog-refresh-key'],
  ['json', 'catalog-access-key'],
  ['text', 'echoed-api-key'],
])('refuses a credential echo before printing %s', async (format, credential) => {
  const issuer = 'https://issuer.example';
  const fetchMock = vi.fn(async (url: URL) =>
    url.pathname.endsWith('/refresh')
      ? Response.json({ accessToken: 'catalog-access-key' })
      : Response.json({
          version: 1,
          nodes: [{ kind: 'text', text: format === 'text' ? `embedded-${credential}` : 'text' }],
          data: [{ debug: { [`prefix-${credential}`]: 'echo' } }],
        }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(
    format === 'json' ? ['connect', 'cloud', 'list', '--json'] : ['connect', 'cloud', 'list'],
    {
      env:
        format === 'json'
          ? { AGENT_DEVICE_STATE_DIR: storeSession(issuer) }
          : {
              AGENT_DEVICE_CLOUD_BASE_URL: issuer,
              AGENT_DEVICE_CLOUD_API_KEY_ORIGIN: issuer,
              AGENT_DEVICE_CLOUD_API_KEY: credential,
            },
    },
  );
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).toContain('invalid catalog view');
  expect(result.stdout + result.stderr).not.toContain(credential);
});

test('refuses a credential formed when catalog text is sanitized', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ ...emptyView, nodes: [{ kind: 'text', text: 'catalog-\u0000fixture-key' }] }),
  );
  const result = await runCliCapture(['connect', 'cloud', 'list'], {
    env: { AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key' },
  });

  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('invalid catalog view');
  expect(result.stderr).not.toContain('catalog-fixture-key');
});

test('a provider named list keeps the provider route and ignores ambient live', async () => {
  const resolve = vi.fn(() => ({ profile: { leaseProvider: 'list', platform: 'ios' } }));
  const { storePluginCandidates } = await import('@agent-device/plugins/store');
  const candidate = {
    source: 'store' as const,
    package: '@agent-device/list-fixture',
    load: () => ({
      apiVersion: 3,
      contributes: [
        {
          kind: 'provider',
          provider: 'list',
          credentials: { variables: [] },
          setup: () => ({}),
          connection: {
            capabilities: {
              leaseKind: 'direct-device-provider',
              requiresAppAttachment: false,
              requiresRemoteDaemon: false,
              supportsArtifacts: true,
              supportsDeferredAppSelection: false,
              supportsDirectPortReverse: false,
              usesCloudWebDriverLease: true,
            },
            resolve,
            verify: async () => ({
              provider: 'list',
              service: 'Fixture provider',
              verificationMessage: 'verified',
            }),
          },
        },
      ],
    }),
  };
  vi.mocked(storePluginCandidates).mockResolvedValueOnce([candidate]);
  const fetchMock = vi.fn(async () => Response.json(emptyView));
  vi.stubGlobal('fetch', fetchMock);
  const env = { AGENT_DEVICE_SESSION: 'fixture-session', AGENT_DEVICE_LIVE: 'true' };
  const provider = await runCliCapture(['connect', 'list', '--json'], { env });
  expect(provider.code, provider.stdout + provider.stderr).toBeNull();
  expect(resolve).toHaveBeenCalledOnce();
  expect(fetchMock).not.toHaveBeenCalled();
  const catalog = await runCliCapture(['connect', 'cloud', 'list', '--json'], {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key' },
  });
  expect(catalog.code, catalog.stdout + catalog.stderr).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
});

test('a build-only provider named list leaves connect list to the catalog', async () => {
  const { storePluginCandidates } = await import('@agent-device/plugins/store');
  const build = { run: async () => ({ artifactPath: 'unused' }) };
  vi.mocked(storePluginCandidates).mockResolvedValueOnce([
    {
      source: 'store',
      load: () => ({ apiVersion: 3, contributes: [{ kind: 'provider', provider: 'list', build }] }),
    },
  ]);
  const fetchMock = vi.fn(async () => Response.json(emptyView));
  vi.stubGlobal('fetch', fetchMock);
  const result = await runCliCapture(['connect', 'list', '--json'], {
    env: { AGENT_DEVICE_CLOUD_API_KEY: 'catalog-fixture-key' },
  });
  expect(result.code, result.stdout + result.stderr).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
});
