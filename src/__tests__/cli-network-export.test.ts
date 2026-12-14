import { createAgentDeviceClient } from '@agent-device/client';
import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mkdtempForTest } from '@agent-device/test-kit';
import { runCliCapture } from './cli-capture.ts';
vi.mock('@agent-device/plugins/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/plugins/store')>()),
  storePluginCandidates: async (env: NodeJS.ProcessEnv) => [
    {
      source: 'store',
      package: '@agent-device/browserstack',
      load: async () =>
        (await import('@agent-device/browserstack')).default(
          env.TEST_KEY ? { credentials: { username: 'configured', accessKey: env.TEST_KEY } } : {},
        ),
    },
  ],
}));
test('network export writes the BrowserStack HAR to a file with provider credentials', async () => {
  const tmpDir = await mkdtempForTest('agent-device-network-export-');
  const outPath = path.join(tmpDir, 'session.har');
  const har = { log: { entries: [{ request: {} }, { request: {} }] } };
  const realFetch = globalThis.fetch;
  let requestedUrl: string | undefined;
  let authHeader: string | null | undefined;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    authHeader = new Headers(init?.headers).get('authorization');
    // The HAR URL is build-scoped, so the export resolves the build from session details first.
    if (!url.endsWith('/networklogs')) {
      return new Response(JSON.stringify({ automation_session: { build_hashed_id: 'build-9' } }), {
        status: 200,
      });
    }
    requestedUrl = url;
    return new Response(JSON.stringify(har), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await runCliCapture(
      ['network', 'export', '--out', outPath, '--provider-session', 'wd-1'],
      // Provider session id is explicit, so the export never calls the daemon.
      async () => ({ ok: true, data: {} }),
      {
        env: { BROWSERSTACK_USERNAME: 'user', BROWSERSTACK_ACCESS_KEY: 'key' },
      },
    );

    assert.equal(result.code, null);
    assert.equal(result.calls.length, 0);
    assert.equal(
      requestedUrl,
      'https://api.browserstack.com/app-automate/builds/build-9/sessions/wd-1/networklogs',
    );
    assert.equal(authHeader, `Basic ${Buffer.from('user:key').toString('base64')}`);
    assert.match(result.stdout, /Wrote 2 HAR entries to /);
    assert.deepEqual(JSON.parse(await fs.readFile(outPath, 'utf8')), har);
  } finally {
    globalThis.fetch = realFetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('network export fails clearly when BrowserStack credentials are missing', async () => {
  const result = await runCliCapture(
    ['network', 'export', '--out', '/tmp/x.har', '--provider-session', 'wd-1'],
    async () => ({ ok: true, data: {} }),
    { env: { BROWSERSTACK_USERNAME: undefined, BROWSERSTACK_ACCESS_KEY: undefined } },
  );

  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /BROWSERSTACK_USERNAME/);
});

test('active lease resolves session and uses the plugin credentials on the client', async () => {
  const cwd = await mkdtempForTest('agent-device-active-har-');
  const out = path.join(cwd, 'active.har');
  const headers: string[] = [];
  const fetchStub = vi.fn(async (input: unknown, init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get('authorization') ?? '');
    return Response.json(
      String(input).endsWith('/networklogs')
        ? { log: { entries: [] } }
        : { automation_session: { build_hashed_id: 'build-9' } },
    );
  });
  vi.stubGlobal('fetch', fetchStub);
  try {
    const result = await runCliCapture(
      ['network', 'export', '--out', out],
      async () => ({
        ok: true,
        data: {
          provider: 'browserstack',
          providerSessionId: 'session-a',
          status: 'ready',
          cloudArtifacts: [],
        },
      }),
      {
        env: {
          AGENT_DEVICE_HOME: cwd,
          TEST_KEY: 'key',
          BROWSERSTACK_USERNAME: 'unused',
          BROWSERSTACK_ACCESS_KEY: 'unused',
        },
      },
    );
    assert.equal(result.code, null, result.stderr);
    assert.deepEqual(
      result.calls.map((call) => call.command),
      ['artifacts'],
    );
    assert.deepEqual(
      headers,
      Array(2).fill('Basic ' + Buffer.from('configured:key').toString('base64')),
    );
    assert.deepEqual(JSON.parse(await fs.readFile(out, 'utf8')), { log: { entries: [] } });
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an explicit unavailable provider never falls back to a different exporter', async () => {
  const result = await runCliCapture([
    'network',
    'export',
    '--provider',
    'unregistered',
    '--provider-session',
    'session-a',
    '--out',
    'out.har',
  ]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /network export capability/);
  assert.equal(result.calls.length, 0);
});

test('network export uses the caller’s lease and credentials for artifact discovery', async () => {
  let calls = 0;
  const client = createAgentDeviceClient(
    { leaseId: 'other' },
    {
      transport: async (request, context) => {
        calls++;
        assert.equal(request.command, 'artifacts');
        assert.equal(request.meta?.leaseId, 'selected');
        assert.equal(request.meta?.tenantId, 'team');
        assert.equal(context?.authToken, 'token');
        throw new Error('discovery reached');
      },
    },
  );
  const options = {
    action: 'export',
    out: 'unused.har',
    tenant: 'team',
    leaseId: 'selected',
    daemonAuthToken: 'token',
  } as const;
  await assert.rejects(client.observability.network(options), /discovery reached/);
  await assert.rejects(client.observability.network({ ...options, signal: AbortSignal.abort() }));
  assert.equal(calls, 1);
});
