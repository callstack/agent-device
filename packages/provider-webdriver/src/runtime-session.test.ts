import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';
import { createCloudWebDriverRuntime, type CloudWebDriverRuntimeOptions } from './runtime.ts';
import { consumeAllProfileFields } from './profile-fields.fixtures.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('session allocation preserves its primary failure when provider cleanup also fails', async () => {
  let cleanupCalled = false;
  globalThis.fetch = async () => jsonResponse({ value: { message: 'create session failed' } }, 500);
  const runtime = makeRuntime({
    prepareSession: async ({ base }) => ({
      ...base,
      cleanup: async () => {
        cleanupCalled = true;
        throw new Error('provider cleanup failed');
      },
    }),
  });

  const lease = makeLease();
  try {
    await assert.rejects(
      () => runtime.leaseLifecycle.allocate!(lease),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.match(error.message, /create session failed/);
        assert.equal(error.details?.cleanupError, 'provider cleanup failed');
        return true;
      },
    );
    assert.equal(cleanupCalled, true);
    assert.deepEqual(await runtime.leaseLifecycle.release!(lease), { release: 'unknown' });
  } finally {
    await assert.rejects(runtime.shutdown(), { code: 'COMMAND_FAILED' });
  }
});

// #1774: when the transport gives up on `POST /session`, the provider may still
// finish it. The error names the lease the capabilities were labelled with so
// an operator can find and stop the maybe-orphaned billed session, rather than
// this process guessing at REST cleanup of a session it never owned.
test('a create-timeout surfaces provider evidence for the maybe-leaked session', async () => {
  vi.useFakeTimers();
  let entered!: () => void;
  const createEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  globalThis.fetch = async (_input, init) =>
    await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      entered();
    });
  const runtime = makeRuntime({
    provider: 'browserstack',
    platform: 'ios',
    requestPolicy: { retryAttempts: 0, sessionCreateTimeoutMs: 40 },
  });
  const lease = { ...makeLease(), leaseProvider: 'browserstack' };

  try {
    const rejected = assert.rejects(runtime.leaseLifecycle.allocate!(lease), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'provider_session_create_timeout');
      assert.equal(error.details?.provider, 'browserstack');
      assert.equal(error.details?.leaseId, lease.leaseId);
      assert.match(String(error.details?.hint), new RegExp(lease.leaseId));
      return true;
    });
    await createEntered;
    await vi.advanceTimersByTimeAsync(40);
    await rejected;
    assert.deepEqual(await runtime.leaseLifecycle.release!(lease), { release: 'unknown' });
  } finally {
    vi.useRealTimers();
    await assert.rejects(runtime.shutdown(), { code: 'COMMAND_FAILED' });
  }
});

/**
 * `DELETE /session/{id}` is idempotent: one transient hub failure is retried rather than left as a
 * billed session, and a hub that no longer knows the session (`invalid session id`) has ended it.
 */
test.each([
  ['a transient delete failure is retried', 502, '<html>Bad Gateway</html>'],
  [
    'a delete answered invalid session id',
    404,
    JSON.stringify({ value: { error: 'invalid session id', message: 'session not found' } }),
  ],
] as const)('%s confirms the release', async (_name, status, body) => {
  const deletes: number[] = [];
  globalThis.fetch = async (input, init) => {
    const method = init?.method ?? new Request(input as RequestInfo).method;
    if (method !== 'DELETE') return jsonResponse({ sessionId: 'session-1', capabilities: {} });
    deletes.push(deletes.length);
    return deletes.length === 1 ? new Response(body, { status }) : jsonResponse({ value: null });
  };
  const runtime = makeRuntime({ requestPolicy: { retryAttempts: 1, retryDelayMs: 1 } });
  const lease = makeLease();

  try {
    await runtime.leaseLifecycle.allocate!(lease);
    assert.deepEqual(await runtime.leaseLifecycle.release!(lease), {
      release: 'confirmed',
      provider: { provider: 'webdriver-test', providerSessionId: 'session-1' },
    });
  } finally {
    await runtime.shutdown();
  }
});

test('a lost create response keeps the WebDriver rental unresolved', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('connection closed after POST');
  };
  const runtime = makeRuntime({ requestPolicy: { retryAttempts: 0 } });
  const lease = makeLease();
  try {
    await assert.rejects(
      runtime.leaseLifecycle.allocate!(lease),
      (error) => error instanceof AppError && error.details?.dispatched === 'unknown',
    );
    assert.deepEqual(await runtime.leaseLifecycle.release!(lease), { release: 'unknown' });
  } finally {
    await assert.rejects(runtime.shutdown(), { code: 'COMMAND_FAILED' });
  }
});

test('cloud artifact lookup does not accept a provider session id without its lease', async () => {
  let listCalls = 0;
  const runtime = makeRuntime({
    listArtifacts: async () => {
      listCalls += 1;
      return {
        provider: 'webdriver-test',
        status: 'ready',
        cloudArtifacts: [],
      };
    },
  });

  try {
    const cloudArtifacts = runtime.cloudArtifacts;
    assert.ok(cloudArtifacts);
    const result = await cloudArtifacts.listCloudArtifacts?.({
      provider: 'webdriver-test',
      providerSessionId: 'never-authorized',
    });
    assert.equal(result, undefined);
    assert.equal(listCalls, 0);
  } finally {
    await runtime.shutdown();
  }
});

test('a canceled command stops the paced text it is typing into the session', async () => {
  const controller = new AbortController();
  const sent: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/session')) {
      return jsonResponse({ value: { sessionId: 'wd-1', capabilities: {} } });
    }
    if (url.endsWith('/keys')) {
      sent.push(...(JSON.parse(String(init?.body)) as { value: string[] }).value);
      controller.abort();
    }
    return jsonResponse({ value: null });
  };
  const runtime = makeRuntime({ platform: 'ios' });
  const lease = makeLease();

  try {
    await runtime.leaseLifecycle.allocate!(lease);
    const [device] = (await runtime.deviceInventoryProvider({
      leaseProvider: 'webdriver-test',
      leaseId: lease.leaseId,
    }))!;
    await assert.rejects(
      runtime.getInteractor(device!, { signal: controller.signal })!.type('abc', 1),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === 'request_canceled' &&
        error.details?.dispatchedSteps === 1,
    );
    assert.deepEqual(sent, ['a']);
  } finally {
    await runtime.shutdown();
  }
});

function makeRuntime(overrides: Partial<CloudWebDriverRuntimeOptions> = {}) {
  return createCloudWebDriverRuntime({
    clientVersion: 'test',
    env: {},
    provider: 'webdriver-test',
    endpoint: 'https://webdriver.test/wd/hub/',
    platform: 'android',
    deviceName: 'Test device',
    profileFields: consumeAllProfileFields('webdriver-test'),
    requestPolicy: { retryAttempts: 0 },
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeLease(): DeviceLease {
  return {
    leaseId: 'lease-1',
    tenantId: 'team-a',
    runId: 'run-a',
    clientId: 'client-a',
    leaseProvider: 'webdriver-test',
    backend: 'android-instance',
    deviceKey: 'webdriver-test:device-a',
    createdAt: 1,
    expiresAt: 2,
    heartbeatAt: 1,
  };
}
