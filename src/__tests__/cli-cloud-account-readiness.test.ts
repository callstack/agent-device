import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';
import { cloudEnv, connectArgs, hostedDevice } from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A broker that answers the readiness check with `readiness` and books like `stubCloudApi`. */
function stubBroker(readiness: Response) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}${url.search}`);
    if (init.method === 'GET' && url.pathname === '/v1/sessions/readiness') return readiness;
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST') return Response.json(hostedDevice, { status: 201 });
    if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  return calls;
}

test('connect cloud checks readiness after sign-in, then books a ready account', async () => {
  const calls = stubBroker(Response.json({ ready: true, blockers: [] }));

  const connected = await runCliCapture(connectArgs, { env: cloudEnv() });

  expect(connected.code, connected.stdout).toBeNull();
  expect(calls[0]).toBe('GET /v1/sessions/readiness?platform=ios');
  expect(calls).toContain('POST /v1/sessions');
});

test('connect cloud --json fails once with every blocker and books nothing', async () => {
  const calls = stubBroker(
    Response.json({
      ready: false,
      blockers: [
        {
          error: 'setup_required',
          setupBy: 'caller',
          setupUrl: 'https://cloud.example/app/settings',
        },
        {
          error: 'insufficient_balance',
          requiredUsdMicros: '500000',
          availableUsdMicros: '0',
          shortfallUsdMicros: '500000',
          topUpUrl: 'https://cloud.example/app/billing#top-up',
        },
      ],
    }),
  );

  const refused = await runCliCapture(connectArgs, { env: cloudEnv() });

  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    hint: 'Finish setup and top up $0.50, then run the command again:\nSetup: https://cloud.example/app/settings\nTop up: https://cloud.example/app/billing#top-up',
    details: {
      reason: 'setup_required',
      blockers: ['setup_required', 'insufficient_balance'],
      setupBy: 'caller',
      setupUrl: 'https://cloud.example/app/settings',
      topUpUrl: 'https://cloud.example/app/billing#top-up',
    },
  });
  expect(calls).toEqual(['GET /v1/sessions/readiness?platform=ios']);
});

test('connect cloud books through create when the cloud has no readiness check', async () => {
  const calls = stubBroker(Response.json({ error: 'not_found' }, { status: 404 }));

  const connected = await runCliCapture(connectArgs, { env: cloudEnv() });

  expect(connected.code, connected.stdout).toBeNull();
  expect(calls).toContain('POST /v1/sessions');
});

test('Ctrl-C during the first readiness check exits 130 and books nothing', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}`);
    process.emit('SIGINT');
    init.signal?.throwIfAborted();
    return Response.json({ ready: true, blockers: [] });
  });

  const result = await runCliCapture(connectArgs, { env: cloudEnv() });

  expect(result.code).toBe(130);
  expect(JSON.parse(result.stdout).error.details).toMatchObject({
    reason: 'connect_cancelled',
    stage: 'readiness',
  });
  expect(calls).toEqual(['GET /v1/sessions/readiness']);
});

test('a forced replacement checks readiness before it ends the connection it replaces', async () => {
  const env = cloudEnv();
  stubBroker(Response.json({ ready: true, blockers: [] }));
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const calls = stubBroker(
    Response.json({ ready: false, blockers: [{ error: 'insufficient_balance' }] }),
  );

  const refused = await runCliCapture([...connectArgs, '--force'], { env });

  expect(JSON.parse(refused.stdout).error.code).toBe('ACCOUNT_ACTION_REQUIRED');
  expect(calls).toEqual(['GET /v1/sessions/readiness?platform=ios']);
});

test('a forced target switch is refused before the account readiness check', async () => {
  const env = cloudEnv();
  stubBroker(Response.json({ ready: true, blockers: [] }));
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const calls = stubBroker(
    Response.json({ ready: false, blockers: [{ error: 'insufficient_balance' }] }),
  );

  const refused = await runCliCapture([...connectArgs, '--force', '--target', 'tv'], { env });

  expect(JSON.parse(refused.stdout).error).toMatchObject({
    code: 'INVALID_ARGS',
    details: { target: 'tv', active: 'mobile' },
  });
  expect(calls).toEqual([]);
});
