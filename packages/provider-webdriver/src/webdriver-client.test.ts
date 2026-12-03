import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { WebDriverClient } from './webdriver-client.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

// #1658: `fill` blind-settles and types when the keyboard route is unsupported.
// Anything else reaching that branch would degrade a real provider failure into
// a blind text entry, so the split is pinned against the actual wire shapes.
test('is_keyboard_shown reports an unimplemented route as unsupported', async () => {
  // Appium's own answer for a route the driver does not have.
  const client = await connectedClient(
    webDriverResponse(404, { value: { error: 'unknown command', message: 'Unknown command' } }),
  );

  assert.equal(await client.isKeyboardShown(), 'unsupported');
});

test('is_keyboard_shown reports a non-boolean answer as unsupported', async () => {
  const client = await connectedClient(webDriverResponse(200, { value: null }));

  assert.equal(await client.isKeyboardShown(), 'unsupported');
});

// The status is identical to an unimplemented route's, so a status-only test
// would read a dead session as a missing feature and keep typing into it.
test('is_keyboard_shown propagates a dead session, which shares the 404', async () => {
  const client = await connectedClient(
    webDriverResponse(404, {
      value: {
        error: 'invalid session id',
        message: 'A session is either terminated or not started',
      },
    }),
  );

  await assert.rejects(client.isKeyboardShown(), (error: AppError) => {
    assert.match(error.message, /terminated or not started/);
    return true;
  });
});

test('is_keyboard_shown propagates a grid failure', async () => {
  const client = await connectedClient(
    webDriverResponse(503, { value: { message: 'provider backend unavailable' } }),
  );

  await assert.rejects(client.isKeyboardShown(), (error: AppError) => {
    assert.match(error.message, /provider backend unavailable/);
    return true;
  });
});

// The readiness poll advertises a 2s budget; without the override each probe
// would inherit the client's 30s default and one hung request could hold it
// there. A stub that answers only the abort proves the caller's bound is the
// one in force — were it ignored, this test would hang to its own timeout.
test('is_keyboard_shown honors a caller timeout shorter than the client default', async () => {
  const client = await connectedClient(
    async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      }),
  );

  await assert.rejects(client.isKeyboardShown(50), (error: AppError) => {
    assert.equal(error.details?.reason, 'webdriver_request_timeout');
    assert.equal(error.details?.timeoutMs, 50);
    return true;
  });
});

test('installApp aborts an in-flight provider request when its binding is cancelled', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  let settleRequest: (() => void) | undefined;
  const client = await connectedClient(
    async (_input, init) =>
      await new Promise<Response>((resolve) => {
        requestSignal = init?.signal ?? undefined;
        settleRequest = () =>
          resolve(
            new Response(JSON.stringify({ value: {} }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
      }),
  );

  const pending = client.installApp('/tmp/App.apk', controller.signal);
  await Promise.resolve();
  controller.abort(new Error('request cancelled'));
  await Promise.resolve();

  try {
    assert.equal(requestSignal?.aborted, true);
  } finally {
    settleRequest?.();
    await pending.catch(() => undefined);
  }
});

// #2509: a page-source read that outlived its request was dropped by the client
// while Appium kept walking the tree server-side. Providers serialize commands
// per session, so every later request queued behind an orphan nobody was
// waiting for. Cancellation must reach `/source` the way it reaches `/install_app`.
test('source aborts an in-flight provider request when its binding is cancelled', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const client = await connectedClient(
    async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        requestSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      }),
  );

  const pending = client.source({ signal: controller.signal });
  await Promise.resolve();
  controller.abort(new Error('request cancelled'));

  await assert.rejects(pending, /request cancelled/);
  assert.equal(requestSignal?.aborted, true);
});

// App activation falls back to `mobile: activateApp` only on the driver's own refusal of the route.
test('app activation falls back on a W3C unknown command but not on a gateway 404 page', async () => {
  for (const [first, fallsBack] of [
    [
      () =>
        new Response(JSON.stringify({ value: { error: 'unknown command', message: 'x' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      true,
    ],
    [() => new Response('<html>Not Found</html>', { status: 404 }), false],
  ] as const) {
    const routes: string[] = [];
    const client = await connectedClient(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      routes.push(url.pathname.endsWith('/execute/sync') ? 'sibling' : 'route');
      return routes.length === 1 ? first() : webDriverResponse(200, { value: null })(input, init);
    });
    const activation = client.activateApp('com.example.app');
    if (fallsBack) await activation;
    else await assert.rejects(activation);
    assert.deepEqual(routes, fallsBack ? ['route', 'sibling'] : ['route']);
  }
});

// #1774: `POST /session` is the one non-idempotent request, and a retry after a
// failed create is a second billed device session. A 5xx that the transport
// would retry on any other route must reach the caller unretried here.
test('createSession does not retry a transient create failure', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ value: { message: 'grid busy' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const client = new WebDriverClient({
    clientVersion: '0.0.0-test',
    env: {},
    endpoint: 'http://cloud-webdriver.test/wd/hub/',
    // A retry-enabled policy would double a normal request; createSession must
    // still refuse to retry regardless of the client's retry budget.
    requestPolicy: { timeoutMs: 30_000, retryAttempts: 3 },
  });

  await assert.rejects(client.createSession({ platformName: 'iOS' }), /grid busy/);
  assert.equal(calls, 1);
});

// The device-allocation phase routinely runs 45–90s on cloud iOS real devices,
// far past the per-request default that suits a settled session's round trips.
// A create that answers after the default 30s window must still land (#1774).
test('createSession waits on its own budget, not the per-request default', async () => {
  let sessionRequestTimeoutMs: number | undefined;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/session')) {
      const startedAt = Date.now();
      init?.signal?.addEventListener('abort', () => {
        sessionRequestTimeoutMs = Date.now() - startedAt;
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      return new Response(JSON.stringify({ value: { sessionId: 'wd-slow', capabilities: {} } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const client = new WebDriverClient({
    clientVersion: '0.0.0-test',
    env: {},
    endpoint: 'http://cloud-webdriver.test/wd/hub/',
    // A create bound by this 20ms default would abort before the 60ms answer;
    // the dedicated session-create budget is what keeps it alive.
    requestPolicy: { timeoutMs: 20, retryAttempts: 0, sessionCreateTimeoutMs: 5_000 },
  });

  const session = await client.createSession({ platformName: 'iOS' });
  assert.equal(session.sessionId, 'wd-slow');
  assert.equal(sessionRequestTimeoutMs, undefined, 'the create request must not have been aborted');
});

// The operation deadline (the daemon's remaining lease-allocation budget) can
// only SHORTEN the create budget: a request that already spent most of its
// allocation window on provider preparation must not start a 180s device
// allocation it cannot wait out (#1774).
test('createSession is bounded by the operation deadline when it is shorter', async () => {
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/session')) {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const client = new WebDriverClient({
    clientVersion: '0.0.0-test',
    env: {},
    endpoint: 'http://cloud-webdriver.test/wd/hub/',
    requestPolicy: { timeoutMs: 30_000, retryAttempts: 0, sessionCreateTimeoutMs: 180_000 },
  });

  await assert.rejects(
    client.createSession({ platformName: 'iOS' }, { deadline: Date.now() + 40 }),
    (error: AppError) => {
      assert.equal(error.details?.reason, 'webdriver_request_timeout');
      assert.ok(
        typeof error.details?.timeoutMs === 'number' && error.details.timeoutMs <= 40,
        `create should be bounded by the ~40ms deadline, got ${String(error.details?.timeoutMs)}`,
      );
      return true;
    },
  );
});

// The pre-tap lookup consumes identity only; geometry must not be requested here.
test('activeElementReference reads only the focused identity, not its geometry', async () => {
  const paths: string[] = [];
  const client = await connectedClient(async (input) => {
    paths.push(new URL(String(input instanceof Request ? input.url : input)).pathname);
    return Response.json({ value: { [W3C_ELEMENT_KEY]: 'el-1' } });
  });

  assert.deepEqual(await client.activeElementReference(), { id: 'el-1' });
  assert.deepEqual(paths, ['/wd/hub/session/wd-1/element/active']);
});

// The focused element is the only signal that can say WHICH field took focus,
// so `fill` fails closed when it is unavailable. Each wire shape it
// distinguishes is pinned here.
test('activeElement returns the focused element id and rect', async () => {
  const client = await connectedClient(
    webDriverRoutes({
      '/element/active': { body: { value: { [W3C_ELEMENT_KEY]: 'el-1' } } },
      '/rect': { body: { value: { x: 20, y: 300, width: 350, height: 44 } } },
    }),
  );

  assert.deepEqual(await client.activeElement(), {
    id: 'el-1',
    rect: { x: 20, y: 300, width: 350, height: 44 },
  });
});

// A form with nothing focused yet is an expected state, not a broken driver —
// the caller must keep polling rather than give up.
test('activeElement reports nothing focused as none', async () => {
  const client = await connectedClient(
    webDriverRoutes({
      '/element/active': {
        status: 404,
        body: { value: { error: 'no such element', message: 'nothing focused' } },
      },
    }),
  );

  assert.equal(await client.activeElement(), 'none');
});

// Focus moved between the two round trips. A race the caller can simply retry
// out of, not a failure worth ending the fill on.
test('activeElement reports an element that vanished before its rect as none', async () => {
  const client = await connectedClient(
    webDriverRoutes({
      '/element/active': { body: { value: { [W3C_ELEMENT_KEY]: 'el-1' } } },
      '/rect': {
        status: 404,
        body: { value: { error: 'no such element', message: 'stale element' } },
      },
    }),
  );

  assert.equal(await client.activeElement(), 'none');
});

// A grid that answers 200/null is not implementing the route: the spec reports
// "nothing focused" as a `no such element` error. Reading null as "nothing
// focused" would fail every fill on such a grid instead of falling back.
test('activeElement reports a non-element answer as unsupported', async () => {
  const client = await connectedClient(
    webDriverRoutes({ '/element/active': { body: { value: null } } }),
  );

  assert.equal(await client.activeElement(), 'unsupported');
});

test('activeElement reports an unimplemented route as unsupported', async () => {
  const client = await connectedClient(
    webDriverRoutes({
      '/element/active': {
        status: 404,
        body: { value: { error: 'unknown command', message: 'Unknown command' } },
      },
    }),
  );

  assert.equal(await client.activeElement(), 'unsupported');
});

// Same discipline as the keyboard route: a dead session shares the 404 and must
// never be mistaken for a driver that simply lacks the feature.
test('activeElement propagates a dead session, which shares the 404', async () => {
  const client = await connectedClient(
    webDriverRoutes({
      '/element/active': {
        status: 404,
        body: {
          value: { error: 'invalid session id', message: 'A session is either terminated' },
        },
      },
    }),
  );

  await assert.rejects(client.activeElement(), (error: AppError) => {
    assert.match(error.message, /terminated/);
    return true;
  });
});

// `timeoutMs` bounds the OPERATION, not each request in it. Given the full
// budget twice, these two sequential round trips would together take double it
// — a probe handed the 1.5s left of a 2s readiness deadline would run 3s and
// overrun the deadline it came from. Real time is unavoidable here: the defect
// IS elapsed transport time across two calls.
test('activeElement bounds its two sequential requests by one shared budget', async () => {
  const firstCallMs = 80;
  const budgetMs = 200;
  let rectRequestBudgetMs: number | undefined;
  const client = await connectedClient(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/rect')) {
      // Never answers; only its own abort ends it, so how long it was allowed
      // to run is exactly the budget it was handed.
      const startedAt = Date.now();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          rectRequestBudgetMs = Date.now() - startedAt;
          reject(init.signal?.reason as Error);
        });
      });
    }
    await new Promise((resolve) => setTimeout(resolve, firstCallMs));
    return new Response(JSON.stringify({ value: { [W3C_ELEMENT_KEY]: 'el-1' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  // The transport's own deadline surfaces as the typed timeout (#1774), not a
  // raw AbortSignal.timeout() DOMException — assert that contract, and that the
  // budget the second request was handed is what the first call left over.
  await assert.rejects(client.activeElement(budgetMs), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'webdriver_request_timeout');
    assert.ok(
      typeof error.details?.timeoutMs === 'number' &&
        error.details.timeoutMs < budgetMs - firstCallMs / 2,
      `the rect request's budget must be the shared remainder, got ${String(error.details?.timeoutMs)}`,
    );
    return true;
  });

  assert.ok(rectRequestBudgetMs !== undefined, 'the rect request should have been made');
  // It must get what the first call left (~120ms), never a fresh 200ms.
  assert.ok(
    rectRequestBudgetMs < budgetMs - firstCallMs / 2,
    `rect request was allowed ${rectRequestBudgetMs}ms of a shared ${budgetMs}ms budget already ${firstCallMs}ms spent`,
  );
});

test('element clear and replacement address the same encoded element reference', async () => {
  const calls: Array<{ path: string; method: string | undefined; body: unknown }> = [];
  const client = await connectedClient(async (input, init) => {
    calls.push({
      path: new URL(String(input)).pathname,
      method: init?.method,
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    return new Response(JSON.stringify({ value: null }), { status: 200 });
  });

  await client.clearElement('field/one');
  await client.sendElementKeys('field/one', 'a😀');

  assert.deepEqual(calls, [
    { path: '/wd/hub/session/wd-1/element/field%2Fone/clear', method: 'POST', body: {} },
    {
      path: '/wd/hub/session/wd-1/element/field%2Fone/value',
      method: 'POST',
      body: { text: 'a😀', value: ['a', '😀'] },
    },
  ]);
});

for (const operation of ['clear', 'replace'] as const) {
  test(`element ${operation} does not retry a provider failure`, async () => {
    let calls = 0;
    globalThis.fetch = webDriverResponse(200, { value: { sessionId: 'wd-1', capabilities: {} } });
    const client = new WebDriverClient({
      clientVersion: '0.0.0-test',
      env: {},
      endpoint: 'http://cloud-webdriver.test/wd/hub/',
      requestPolicy: { retryAttempts: 3 },
    });
    await client.createSession({ platformName: 'iOS' });
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ value: { message: 'provider unavailable' } }), {
        status: 503,
      });
    };

    await assert.rejects(
      operation === 'clear'
        ? client.clearElement('field')
        : client.sendElementKeys('field', 'replacement'),
      /provider unavailable/,
    );
    assert.equal(calls, 1);
  });
}

const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

/** Dispatches by URL suffix, since `activeElement` makes two round trips. */
function webDriverRoutes(
  routes: Record<string, { status?: number; body: unknown }>,
): typeof globalThis.fetch {
  const keys = Object.keys(routes).sort((a, b) => b.length - a.length);
  return async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const key = keys.find((candidate) => url.includes(candidate));
    const route = key
      ? routes[key]!
      : { status: 500, body: { value: { message: `unrouted ${url}` } } };
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

/** A client with a live session id, so the probes reach the session routes. */
async function connectedClient(respond: typeof globalThis.fetch): Promise<WebDriverClient> {
  globalThis.fetch = webDriverResponse(200, {
    value: { sessionId: 'wd-1', capabilities: {} },
  });
  const client = new WebDriverClient({
    clientVersion: '0.0.0-test',
    env: {},
    endpoint: 'http://cloud-webdriver.test/wd/hub/',
    requestPolicy: { timeoutMs: 30_000, retryAttempts: 0 },
  });
  await client.createSession({ platformName: 'iOS' });
  globalThis.fetch = respond;
  return client;
}

function webDriverResponse(status: number, body: unknown): typeof globalThis.fetch {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
}

test('windowRect honors a bounded single-attempt probe and forwards cancellation', async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    let requestSignal: AbortSignal | undefined;
    const client = await connectedClient(async (_input, init) => {
      calls += 1;
      requestSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      });
    });
    const timedOut = assert.rejects(
      client.windowRect({ timeoutMs: 25, retryAttempts: 0 }),
      (error: AppError) => {
        assert.equal(error.details?.reason, 'webdriver_request_timeout');
        assert.equal(error.details?.timeoutMs, 25);
        return true;
      },
    );
    await vi.advanceTimersByTimeAsync(25);
    await timedOut;
    assert.equal(calls, 1);
    const controller = new AbortController();
    const cancelled = assert.rejects(
      client.windowRect({ timeoutMs: 1000, retryAttempts: 0, signal: controller.signal }),
      /request cancelled/,
    );
    await Promise.resolve();
    controller.abort(new Error('request cancelled'));
    await cancelled;
    assert.equal(requestSignal?.aborted, true);
    assert.equal(calls, 2);
  } finally {
    vi.useRealTimers();
  }
});
