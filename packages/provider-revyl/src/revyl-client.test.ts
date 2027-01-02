import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { REVYL_DEFAULT_BACKEND_URL } from './credentials.ts';
import {
  createRevylClient,
  revylFailureRefusedTheRequest,
  resolveRevylBackendUrl,
  type RevylClient,
} from './revyl-client.ts';

test('uses the public Revyl backend when no URL is configured', () => {
  assert.equal(REVYL_DEFAULT_BACKEND_URL, 'https://backend.revyl.ai');
  assert.equal(resolveRevylBackendUrl('https://backend.revyl.ai/'), REVYL_DEFAULT_BACKEND_URL);
  // A client built without a URL calls that origin, so a fingerprint or a request never ends up with
  // a second, differently-spelled default.
  const client = createRevylClient({
    apiKey: 'test-key',
    clientVersion: '0.0.0-test',
    fetch: stubFetch(() => jsonResponse({ uuid: 'user-1' })),
  });
  assert.equal(client.backendUrl, REVYL_DEFAULT_BACKEND_URL);
});

test('keeps plain HTTP only on loopback', () => {
  assert.equal(resolveRevylBackendUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(resolveRevylBackendUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(
    resolveRevylBackendUrl('http://[::ffff:127.0.0.1]:8787'),
    'http://[::ffff:7f00:1]:8787',
  );
  assert.equal(resolveRevylBackendUrl('http://127.0.0.2:8787'), 'http://127.0.0.2:8787');
  assert.equal(
    resolveRevylBackendUrl('http://[::ffff:127.0.0.2]:8787'),
    'http://[::ffff:7f00:2]:8787',
  );
  assert.throws(() => resolveRevylBackendUrl('http://128.0.0.1:8787'));
  assert.throws(() => resolveRevylBackendUrl('http://[::ffff:8000:1]:8787'));
  assert.throws(
    () => resolveRevylBackendUrl('http://backend.revyl.ai'),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'invalid_provider_url',
  );
});

test('refuses an URL that carries credentials, a query, or a fragment', () => {
  for (const value of [
    'https://key@backend.revyl.ai',
    'https://backend.revyl.ai/?key=secret',
    'https://backend.revyl.ai#token',
    'not a url',
  ]) {
    assert.throws(
      () => resolveRevylBackendUrl(value),
      (error: unknown) =>
        error instanceof AppError && error.details?.reason === 'invalid_provider_url',
      value,
    );
  }
});

test('sends the credentials and attribution headers on every call', async () => {
  const calls: Request[] = [];
  const client = clientResponding(() => jsonResponse({ success: true }), calls);

  await client.workerAction('run-1', 'tap', { x: 1, y: 2 });
  await client.verifyCredentials();

  const action = calls[0]!;
  assert.equal(action.method, 'POST');
  assert.equal(action.headers.get('authorization'), 'Bearer test-key');
  assert.equal(action.headers.get('user-agent'), 'agent-device/0.0.0-test');
  assert.equal(action.headers.get('x-revyl-client'), 'agent-device');
  assert.equal(action.headers.get('x-revyl-agent'), 'agent-device');
  assert.equal(action.headers.get('content-type'), 'application/json');
  // An execution-API call is not a device action, so Revyl is not told a driver is behind it.
  assert.equal(calls[1]!.headers.get('x-revyl-agent'), null);
});

test('reads the typed failure one status names, on the route that answered', async () => {
  const cases: ReadonlyArray<
    Readonly<{
      status: number;
      reason: string;
      code: string;
      call: (client: RevylClient) => Promise<unknown>;
    }>
  > = [
    {
      status: 401,
      reason: 'provider-auth-rejected',
      code: 'UNAUTHORIZED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      status: 403,
      reason: 'provider-auth-rejected',
      code: 'UNAUTHORIZED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      // A 404 on a session route is Revyl's own "no such session", which is what a release of an
      // already-ended session has to read as.
      status: 404,
      reason: 'provider-session-gone',
      code: 'SESSION_NOT_FOUND',
      call: async (client) => await client.stopDeviceSession('session-1'),
    },
    {
      // The same status on a route that names no session is a request the backend did not route.
      status: 404,
      reason: 'provider-request-failed',
      code: 'COMMAND_FAILED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      status: 409,
      reason: 'provider-conflict',
      code: 'COMMAND_FAILED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      status: 400,
      reason: 'provider-request-failed',
      code: 'COMMAND_FAILED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      // A timeout and any server failure leave the verdict unknown, which the caller must not retry
      // blindly.
      status: 408,
      reason: 'provider-unconfirmed',
      code: 'COMMAND_FAILED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      status: 500,
      reason: 'provider-unconfirmed',
      code: 'COMMAND_FAILED',
      call: async (client) => await client.verifyCredentials(),
    },
    {
      // 503 is Revyl's "worker not attached", so it is both uncertain and replayable: the matrix
      // reads the verdict, the retry rule reads the replay. A POST keeps this at one attempt.
      status: 503,
      reason: 'provider-unconfirmed',
      code: 'COMMAND_FAILED',
      call: async (client) => await client.workerAction('run-1', 'tap', { x: 1, y: 2 }),
    },
  ];

  for (const testCase of cases) {
    const client = clientResponding(() => jsonError(testCase.status, 'nope'));
    await assert.rejects(
      async () => await testCase.call(client),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === testCase.code &&
        error.details?.reason === testCase.reason &&
        error.details?.providerStatus === testCase.status &&
        error.details?.providerDetail === 'nope',
      `HTTP ${testCase.status}`,
    );
  }
});

test('a status that left the verdict unknown says so in the hint', async () => {
  const client = clientResponding(() => jsonError(502, 'gateway down'));
  await assert.rejects(
    async () => await client.verifyCredentials(),
    (error: unknown) =>
      error instanceof AppError &&
      typeof error.details?.hint === 'string' &&
      error.details.hint.includes('may have landed'),
  );
});

test('a device read that fails never warns that an action may have landed', async () => {
  const client = clientResponding((call) => {
    if (call === 0) return jsonError(500, 'worker failed');
    throw new DOMException('timed out', 'TimeoutError');
  });
  await assert.rejects(
    async () => await client.captureWorkerScreenshot('run-1'),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'provider-unconfirmed' &&
      error.details?.hint === undefined,
  );

  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
  try {
    await assert.rejects(
      async () => await client.getWorkerHealth('run-1'),
      (error: unknown) =>
        error instanceof AppError &&
        error.message.includes('got no response within') &&
        error.details?.hint === undefined,
    );
  } finally {
    timeout.mockRestore();
  }
});

test('an install status that fails still warns that the install may have landed', async () => {
  const client = clientResponding(() => jsonError(504, 'gateway timeout'));
  await assert.rejects(
    async () => await client.getInstallStatus('run-1', 'install-1'),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'provider-unconfirmed' &&
      typeof error.details.hint === 'string' &&
      error.details.hint.includes('may have landed'),
  );
});

test('a health read outlasts one short network failure', async () => {
  let attempts = 0;
  const client = clientResponding(() => {
    attempts += 1;
    if (attempts === 1) throw new TypeError('fetch failed');
    return jsonResponse({ device_connected: true });
  });
  assert.deepEqual(await client.getWorkerHealth('run-1'), { device_connected: true });
  assert.equal(attempts, 2);
});

test('replays a retried GET and never a side-effecting action', async () => {
  let attempts = 0;
  const client = clientResponding(() => {
    attempts += 1;
    return jsonError(503, 'worker busy');
  });
  await assert.rejects(async () => await client.getWorkerHierarchy('run-1'));
  assert.equal(attempts, 3, 'a read the runtime waits on once is retried on transient statuses');

  attempts = 0;
  const action = clientResponding(() => {
    attempts += 1;
    return jsonError(503, 'worker busy');
  });
  await assert.rejects(async () => await action.workerAction('run-1', 'tap', { x: 1, y: 2 }));
  assert.equal(attempts, 1, 'a tap is never replayed: it may already have landed');
});

test('a hierarchy read that Revyl answers with a 500 is replayed', async () => {
  // Revyl passes the iOS accessibility service's brief empty answer through as a 500; the next read
  // returns the tree.
  let attempts = 0;
  const client = clientResponding(() => {
    attempts += 1;
    return attempts === 1
      ? jsonError(500, 'accessibility unavailable')
      : new Response('[]', { status: 200 });
  });
  assert.equal(await client.getWorkerHierarchy('run-1'), '[]');
  assert.equal(attempts, 2);

  attempts = 0;
  const screenshot = clientResponding(() => {
    attempts += 1;
    return jsonError(500, 'worker failed');
  });
  await assert.rejects(async () => await screenshot.captureWorkerScreenshot('run-1'));
  assert.equal(attempts, 1, 'only the hierarchy read opts into replaying a 500');
});

test('an install status read that Revyl answers with a 500 is replayed', async () => {
  let attempts = 0;
  const client = clientResponding(() => {
    attempts += 1;
    return attempts === 1
      ? jsonError(500, 'Internal server error')
      : jsonResponse({ install_id: 'install-1', status: 'running' });
  });
  assert.deepEqual(await client.getInstallStatus('run-1', 'install-1'), {
    install_id: 'install-1',
    status: 'running',
  });
  assert.equal(attempts, 2);
});

test('a readiness read answers the polling loop on its first attempt', async () => {
  // The readiness loop owns the poll beat and the deadline, so a transport replay in front of these
  // two would hide Revyl's not-ready answer and stall the very wait being polled for.
  for (const read of [
    async (client: RevylClient) =>
      await client.getWorkerHealth('run-1', undefined, { retry: false }),
    async (client: RevylClient) => await client.getWorkerConnection('run-1'),
  ]) {
    let attempts = 0;
    const client = clientResponding(() => {
      attempts += 1;
      return jsonError(503, 'worker not attached');
    });
    await assert.rejects(async () => await read(client));
    assert.equal(attempts, 1, 'the poll sees the answer, not a replay of it');
  }
});

test('a lifecycle stop that Revyl answers with a refusal is still a refusal', async () => {
  const stopped = clientResponding(() =>
    jsonResponse({ success: false, request_accepted: true, message: 'device busy' }),
  );
  await assert.rejects(
    async () => await stopped.stopDeviceSession('session-1'),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'provider-refused' &&
      error.details?.operation === 'stop' &&
      error.message.includes('device busy'),
  );

  const unaccepted = clientResponding(() =>
    jsonResponse({ success: true, request_accepted: false }),
  );
  await assert.rejects(
    async () => await unaccepted.stopDeviceSession('session-1'),
    (error: unknown) => error instanceof AppError && error.details?.reason === 'provider-refused',
  );
});

test('a confirmed lifecycle stop reports the session Revyl ended', async () => {
  const client = clientResponding(() =>
    jsonResponse({ success: true, request_accepted: true, session_id: 'session-1' }),
  );
  assert.deepEqual(await client.stopDeviceSession('session-1'), {
    success: true,
    request_accepted: true,
    session_id: 'session-1',
  });
});

test('a device-proxy action refused inside a 200 body is refused', async () => {
  for (const body of [
    { success: false, error: 'invalid coordinates' },
    // `install` is the action that spells its verdict with a capital.
    { Success: false, error: 'artifact rejected' },
    // Revyl's own driver defaults a verdict-less body to success, but never one that names a failure.
    { error: 'worker crashed' },
  ]) {
    const client = clientResponding(() => jsonResponse(body));
    await assert.rejects(
      async () => await client.workerAction('run-1', 'tap', { x: 1, y: 2 }),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === 'provider-refused' &&
        error.details?.path === '/api/v1/execution/device-proxy/run-1/tap',
      JSON.stringify(body),
    );
  }
});

test('a device-proxy action with no verdict in its body reads as success', async () => {
  const client = clientResponding(() => jsonResponse({ action: 'tap' }));
  assert.deepEqual(await client.workerAction('run-1', 'tap', { x: 1, y: 2 }), { action: 'tap' });
});

test('a device-proxy action that reports itself uncertain stays uncertain', async () => {
  const client = clientResponding(() =>
    jsonResponse({ success: false, execution_uncertain: true, error: 'timeout' }),
  );
  await assert.rejects(
    async () => await client.workerAction('run-1', 'tap', { x: 1, y: 2 }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'provider-unconfirmed',
  );
});

test('a JSON action body that is not JSON reports itself as unusable', async () => {
  const client = clientResponding(() => new Response('<html>gateway</html>', { status: 200 }));
  await assert.rejects(
    async () => await client.verifyCredentials(),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'provider-response-invalid',
  );
});

test('reads a worker action whose body is text or bytes', async () => {
  const client = clientResponding(() => {
    return new Response('<AppiumAUT><XCUIElementTypeButton name="Go"/></AppiumAUT>', {
      status: 200,
      headers: { 'content-type': 'application/xml' },
    });
  });
  assert.match(await client.getWorkerHierarchy('run-1'), /XCUIElementTypeButton/);

  const png = clientResponding(
    () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  );
  assert.deepEqual([...(await png.captureWorkerScreenshot('run-1'))], [0x89, 0x50, 0x4e, 0x47]);
});

test('a binary action whose failure is JSON still reports the typed error', async () => {
  const client = clientResponding(
    () =>
      new Response(JSON.stringify({ detail: 'session expired' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
  );
  await assert.rejects(
    async () => await client.captureWorkerScreenshot('run-1'),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'provider-session-gone',
  );
});

test('a refusal is told from a verdict that never came back', async () => {
  // Cleanup after `start_device` asks exactly one question of a failure: did the backend refuse the
  // request, or is the device possibly rented. Both answers come from the status table. The device-proxy
  // action is a POST, so none of these answers is replayed and the test reads each one as it landed.
  const refused = clientResponding(() => jsonError(409, 'no capacity'));
  await assert.rejects(
    async () => await refused.workerAction('run-1', 'tap', { x: 1, y: 2 }),
    (error: unknown) => revylFailureRefusedTheRequest(error) === true,
    'a conflict is Revyl routing the request and saying no',
  );

  const unconfirmed = clientResponding(() => jsonError(503, 'worker not attached'));
  await assert.rejects(
    async () => await unconfirmed.workerAction('run-1', 'tap', { x: 1, y: 2 }),
    (error: unknown) => revylFailureRefusedTheRequest(error) === false,
    'a server error leaves it unknown whether the request landed',
  );

  // A backend that never answered carries no status at all, which is the least settled answer there is.
  const unreachable = clientResponding(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    async () => await unreachable.workerAction('run-1', 'tap', { x: 1, y: 2 }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'provider-unreachable' &&
      revylFailureRefusedTheRequest(error) === false,
  );
});

test('a read that never reached Revyl is replayed, and a canceled one is not', async () => {
  const unreachableCalls: Request[] = [];
  const flaky = clientResponding((call) => {
    if (call === 0) throw new TypeError('fetch failed');
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  }, unreachableCalls);
  assert.equal(await flaky.getWorkerHierarchy('run-1'), '[]');
  assert.equal(unreachableCalls.length, 2);

  const canceledCalls: Request[] = [];
  const controller = new AbortController();
  const hanging = clientResponding(
    (call) =>
      new Promise<Response>((_, reject) => {
        const request = canceledCalls[call]!;
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        });
        controller.abort();
      }),
    canceledCalls,
  );
  await assert.rejects(
    async () => await hanging.getWorkerHierarchy('run-1', controller.signal),
    (error: unknown) => error instanceof AppError && error.details?.reason === 'request_canceled',
  );
  assert.equal(canceledCalls.length, 1, 'the canceled read is sent once');
});

/** A client whose every answer comes from `reply`, recording each request it makes. */
function clientResponding(
  reply: (call: number) => Response | Promise<Response>,
  calls: Request[] = [],
): RevylClient {
  let index = 0;
  return createRevylClient({
    apiKey: 'test-key',
    backendUrl: 'http://127.0.0.1:9',
    clientVersion: '0.0.0-test',
    fetch: stubFetch((request) => {
      calls.push(request);
      return reply(index++);
    }),
  });
}

function stubFetch(handler: (request: Request) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    return await handler(request);
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function jsonError(status: number, detail: string): Response {
  return new Response(JSON.stringify({ detail }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function oversizedResponse(bytes: number, status = 200, onCancel?: () => void): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        if (!onCancel) controller.close();
      },
      cancel: onCancel,
    }),
    { status },
  );
}

test('an oversized JSON reply is canceled at the text budget', async () => {
  let canceled = 0;
  const client = clientResponding(() =>
    oversizedResponse(1024 * 1024 + 1, 200, () => {
      canceled += 1;
    }),
  );
  await assert.rejects(
    client.verifyCredentials(),
    (error) =>
      error instanceof AppError &&
      error.details?.reason === 'provider_response_too_large' &&
      error.details?.limitBytes === 1024 * 1024,
  );
  assert.equal(canceled, 1);
});

test('a successful hierarchy gets the large budget and an error reply keeps the text budget', async () => {
  const hierarchy = clientResponding(() => oversizedResponse(2 * 1024 * 1024));
  assert.equal((await hierarchy.getWorkerHierarchy('run-1')).length, 2 * 1024 * 1024);
  const failing = clientResponding(() => oversizedResponse(1024 * 1024 + 1, 400));
  await assert.rejects(
    failing.getWorkerHierarchy('run-1'),
    (error) =>
      error instanceof AppError &&
      error.details?.reason !== 'provider_response_too_large' &&
      error.details?.providerStatus === 400,
  );
});
