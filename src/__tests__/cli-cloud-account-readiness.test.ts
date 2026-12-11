import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';
import { removeRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { removeCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import { cloudEnv, connectArgs, hostedDevice, locationOf } from './cli-cloud-session.fixtures.ts';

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
  expect(calls[0]).toBe(
    'GET /v1/sessions/readiness?platform=ios&accepts=%5B%22agent-device-daemon%22%5D',
  );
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
    hint: 'Finish setup and top up the balance, then run the command again:\nFinish setup: https://cloud.example/app/settings\nTop up: https://cloud.example/app/billing#top-up',
    details: {
      reason: 'setup_required',
      blockers: ['setup_required', 'insufficient_balance'],
      setupBy: 'caller',
      setupUrl: 'https://cloud.example/app/settings',
      topUpUrl: 'https://cloud.example/app/billing#top-up',
    },
  });
  expect(calls).toEqual([
    'GET /v1/sessions/readiness?platform=ios&accepts=%5B%22agent-device-daemon%22%5D',
  ]);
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
  expect(calls).toEqual([
    'GET /v1/sessions/readiness?platform=ios&accepts=%5B%22agent-device-daemon%22%5D',
  ]);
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

test('the reported ready time includes the account readiness check before the booking', async () => {
  const realNow = performance.now.bind(performance);
  let offsetMs = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + offsetMs);
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (init.method === 'GET' && url.pathname === '/v1/sessions/readiness') {
      // The account check takes 5 seconds; the resumed budget must not hide them.
      offsetMs += 5_000;
      return Response.json({ ready: true, blockers: [] });
    }
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST') return Response.json(hostedDevice, { status: 201 });
    if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
    return new Response(null, { status: 204 });
  });

  try {
    const connected = await runCliCapture(connectArgs, { env: cloudEnv() });

    expect(connected.code, connected.stdout).toBeNull();
    expect(JSON.parse(connected.stdout).data.readyElapsedMs).toBeGreaterThanOrEqual(5_000);
  } finally {
    vi.restoreAllMocks();
  }
});

test('the readiness check sends the same accepts list as the create request', async () => {
  const bodies: unknown[] = [];
  const readinessUrls: URL[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (init.method === 'GET' && url.pathname === '/v1/sessions/readiness') {
      readinessUrls.push(url);
      return Response.json({ ready: true, blockers: [] });
    }
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json(hostedDevice, { status: 201 });
    }
    if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
    return new Response(null, { status: 204 });
  });

  const connected = await runCliCapture(connectArgs, { env: cloudEnv() });

  expect(connected.code, connected.stdout).toBeNull();
  const [created] = bodies as Array<{ accepts: unknown; platform: string }>;
  expect(readinessUrls).toHaveLength(1);
  expect(JSON.parse(readinessUrls[0]!.searchParams.get('accepts')!)).toEqual(created!.accepts);
  expect(readinessUrls[0]!.searchParams.get('platform')).toBe(created!.platform);
});

test('a forced replacement at the session limit releases the old session, then books', async () => {
  const env = cloudEnv();
  stubBroker(Response.json({ ready: true, blockers: [] }));
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const calls = stubBroker(
    Response.json({ ready: false, blockers: [{ error: 'concurrency_limit' }] }),
  );

  const replaced = await runCliCapture([...connectArgs, '--force'], { env });

  expect(replaced.code, replaced.stdout).toBeNull();
  const methods = calls.map((call) => call.split('?')[0]);
  const released = methods.indexOf(`DELETE /v1/sessions/${hostedDevice.id}`);
  const booked = methods.indexOf('POST /v1/sessions');
  expect(methods[0]).toBe('GET /v1/sessions/readiness');
  expect(released).toBeGreaterThan(0);
  expect(booked).toBeGreaterThan(released);
});

test('a replaced connection that disappears between the passes needs a new readiness check', async () => {
  const env = cloudEnv();
  stubBroker(Response.json({ ready: true, blockers: [] }));
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  let checks = 0;
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}`);
    if (init.method === 'GET' && url.pathname === '/v1/sessions/readiness') {
      checks += 1;
      // Another process disconnects the replaced session, and a competing session takes its slot.
      if (checks === 1) {
        removeCloudConnection(locationOf(env));
        removeRemoteConnectionState(locationOf(env));
      }
      return Response.json({ ready: false, blockers: [{ error: 'concurrency_limit' }] });
    }
    return new Response(null, { status: 204 });
  });

  const refused = await runCliCapture([...connectArgs, '--force'], { env });

  expect(JSON.parse(refused.stdout).error).toMatchObject({
    code: 'ACCOUNT_ACTION_REQUIRED',
    details: { reason: 'concurrency_limit', blockers: ['concurrency_limit'] },
  });
  expect(checks).toBe(2);
  expect(calls).not.toContain('POST /v1/sessions');
});
