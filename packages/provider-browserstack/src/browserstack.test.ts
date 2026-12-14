import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';

import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  browserStackNetworkLogsUrl,
  fetchBrowserStackNetworkLogs,
  listBrowserStackCloudArtifacts,
  resolveBrowserStackAppReference,
  uploadBrowserStackApp,
} from './browserstack.ts';
import { mkdtempForTest } from '@agent-device/test-kit';
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const NETWORK_LOGS_OPTIONS = {
  env: {},
  clientVersion: '0.0.0-test',
  username: 'user',
  accessKey: 'key',
} as const;

// Network logs are build-scoped on the `api` host, not session-scoped on `api-cloud`. The
// session-details host answers this path with an HTML 404, which the caller would otherwise report
// as "networkLogs was not enabled" — a wrong URL misdiagnosed as a missing capability.
test('network-log HAR URL is build-scoped on the api host', () => {
  assert.equal(
    browserStackNetworkLogsUrl('build-9', 'wd-1'),
    'https://api.browserstack.com/app-automate/builds/build-9/sessions/wd-1/networklogs',
  );
  assert.equal(
    browserStackNetworkLogsUrl('build-9', 'wd-1', 'https://hub.example/app-automate/builds/'),
    'https://hub.example/app-automate/builds/build-9/sessions/wd-1/networklogs',
  );
});

test('fetchBrowserStackNetworkLogs returns the HAR and entry count with basic auth', async () => {
  const har = { log: { entries: [{ request: {} }, { request: {} }] } };
  const requestedUrls: string[] = [];
  let authHeader: string | null | undefined;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requestedUrls.push(url);
    authHeader = new Headers(init?.headers).get('authorization');
    // The build id is only known from session details, so the HAR needs that lookup first.
    return url.endsWith('/networklogs')
      ? new Response(JSON.stringify(har), { status: 200 })
      : new Response(JSON.stringify({ automation_session: { build_hashed_id: 'build-9' } }), {
          status: 200,
        });
  };

  const result = await fetchBrowserStackNetworkLogs('wd-1', NETWORK_LOGS_OPTIONS);

  assert.equal(result.entryCount, 2);
  assert.deepEqual(result.har, har);
  assert.equal(result.url, browserStackNetworkLogsUrl('build-9', 'wd-1'));
  assert.ok(requestedUrls.includes(browserStackNetworkLogsUrl('build-9', 'wd-1')));
  // Credentials ride the request, never the result.
  assert.equal(authHeader, `Basic ${Buffer.from('user:key').toString('base64')}`);
});

// BrowserStack answers 404 while it finalises the HAR after the session ends, which is
// indistinguishable by status from "networkLogs was never enabled". The fetch polls rather than
// deciding on the first response.
test('fetchBrowserStackNetworkLogs polls through the finalisation window', async () => {
  const har = { log: { entries: [{ request: {} }] } };
  let networkLogAttempts = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (!url.endsWith('/networklogs')) {
      return new Response(JSON.stringify({ automation_session: { build_hashed_id: 'build-9' } }), {
        status: 200,
      });
    }
    networkLogAttempts += 1;
    // Still finalising: BrowserStack answers 200 with an empty body, not a 404.
    return networkLogAttempts === 1
      ? new Response('', { status: 200 })
      : new Response(JSON.stringify(har), { status: 200 });
  };

  const result = await fetchBrowserStackNetworkLogs('wd-1', {
    ...NETWORK_LOGS_OPTIONS,
    networkLogsTimeoutMs: 100,
    networkLogsPollIntervalMs: 1,
  });

  assert.equal(networkLogAttempts, 2);
  assert.equal(result.entryCount, 1);
});

test('fetchBrowserStackNetworkLogs names both causes once the wait is exhausted', async () => {
  globalThis.fetch = async (input) =>
    String(input).endsWith('/networklogs')
      ? new Response('', { status: 200 })
      : new Response(JSON.stringify({ automation_session: { build_hashed_id: 'build-9' } }), {
          status: 200,
        });

  await assert.rejects(
    fetchBrowserStackNetworkLogs('wd-1', {
      ...NETWORK_LOGS_OPTIONS,
      networkLogsTimeoutMs: 5,
      networkLogsPollIntervalMs: 1,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      // A status alone cannot tell the two apart, so the hint must not assert either one.
      assert.match(String(error.details?.hint), /networkLogs was not enabled/);
      assert.match(String(error.details?.hint), /has not finalised yet/);
      return true;
    },
  );
});

// A non-404 is a lookup failure, not a pending HAR — it must fail on the first response.
test('fetchBrowserStackNetworkLogs does not poll a non-404 failure', async () => {
  let networkLogAttempts = 0;
  globalThis.fetch = async (input) => {
    if (!String(input).endsWith('/networklogs')) {
      return new Response(JSON.stringify({ automation_session: { build_hashed_id: 'build-9' } }), {
        status: 200,
      });
    }
    networkLogAttempts += 1;
    return new Response('Server Error', { status: 500 });
  };

  await assert.rejects(
    fetchBrowserStackNetworkLogs('wd-1', {
      ...NETWORK_LOGS_OPTIONS,
      networkLogsTimeoutMs: 1000,
      networkLogsPollIntervalMs: 1,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.match(error.message, /lookup failed/);
      return true;
    },
  );
  assert.equal(networkLogAttempts, 1);
});

test('a build ID alone does not advertise a HAR or make artifacts ready', async () => {
  globalThis.fetch = async () =>
    Response.json({ automation_session: { build_hashed_id: 'build-9' } });
  const result = await listBrowserStackCloudArtifacts('browserstack', 'wd-1', NETWORK_LOGS_OPTIONS);
  assert.equal(result?.status, 'pending');
  assert.equal(result?.providerSessionId, 'wd-1');
  assert.deepEqual(result?.cloudArtifacts, []);
});

test('the HAR deadline aborts a stalled network request', async () => {
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/networklogs'))
      return Response.json({ automation_session: { build_hashed_id: 'build-9' } });
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  };
  await assert.rejects(
    fetchBrowserStackNetworkLogs('wd-1', { ...NETWORK_LOGS_OPTIONS, networkLogsTimeoutMs: 20 }),
    /served no network-log HAR/,
  );
});

test('BrowserStack upload aborts while the provider request is in flight', async () => {
  const tempDir = await mkdtempForTest('agent-device-browserstack-upload-');
  const appPath = path.join(tempDir, 'App.apk');
  const controller = new AbortController();
  const abortReason = new Error('request cancelled during BrowserStack upload');
  try {
    await fs.writeFile(appPath, 'placeholder');
    globalThis.fetch = async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });

    const pending = uploadBrowserStackApp(
      appPath,
      {
        clientVersion: '0.0.0-test',
        env: {},
        username: 'user',
        accessKey: 'key',
      },
      controller.signal,
    );
    await Promise.resolve();
    controller.abort(abortReason);

    await assert.rejects(pending, (error: unknown) => error === abortReason);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

const upload = { clientVersion: '0.0.0-test', env: {}, username: 'user', accessKey: 'key' };

test('BrowserStack upload sends the file field and fails typed on a gateway error page', async () => {
  const tempDir = await mkdtempForTest('agent-device-browserstack-upload-error-');
  const appPath = path.join(tempDir, 'App.apk');
  try {
    await fs.writeFile(appPath, 'placeholder');
    globalThis.fetch = async (_input, init) => {
      assert.ok(init?.body instanceof FormData);
      assert.ok(init.body.get('file') instanceof Blob);
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    };
    await assert.rejects(uploadBrowserStackApp(appPath, upload), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.message, 'BrowserStack app upload failed.');
      assert.equal(error.details?.status, 502);
      return true;
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('BrowserStack passes bs:// ids and URLs to the hub and uploads only local paths', async () => {
  const tempDir = await mkdtempForTest('agent-device-browserstack-resolve-');
  try {
    await fs.writeFile(path.join(tempDir, 'App.apk'), 'placeholder');
    const fetched: string[] = [];
    globalThis.fetch = async (input) => {
      fetched.push(String(input));
      return new Response(JSON.stringify({ app_url: 'bs://uploaded' }), { status: 200 });
    };
    const resolve = async (app: string) =>
      await resolveBrowserStackAppReference(app, { ...upload, cwd: tempDir });

    assert.equal(await resolve('bs://preuploaded'), 'bs://preuploaded');
    assert.equal(await resolve('https://builds.example/App.apk'), 'https://builds.example/App.apk');
    assert.equal(await resolve('HTTPS://builds.example/App.apk'), 'HTTPS://builds.example/App.apk');
    assert.equal(fetched.length, 0);
    assert.equal(await resolve('App.apk'), 'bs://uploaded');
    assert.deepEqual(fetched, ['https://api-cloud.browserstack.com/app-automate/upload']);
    await assert.rejects(resolve('missing.apk'), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(
        error.message,
        'BrowserStack --provider-app must be a bs:// app id, URL, or existing local app path.',
      );
      return true;
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('BrowserStack refuses a directory typed before any upload request on every route', async () => {
  const tempDir = await mkdtempForTest('agent-device-browserstack-directory-');
  const bundlePath = path.join(tempDir, 'App.app');
  try {
    await fs.mkdir(bundlePath);
    const fetchSpy = vi.fn<typeof fetch>();
    globalThis.fetch = fetchSpy;
    const refusedTyped = (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'INVALID_ARGS');
      assert.equal(error.message, `BrowserStack can only upload a regular app file: ${bundlePath}`);
      assert.equal(error.details?.provider, 'browserstack');
      return true;
    };

    await assert.rejects(uploadBrowserStackApp(bundlePath, upload), refusedTyped);
    await assert.rejects(
      resolveBrowserStackAppReference('App.app', { ...upload, cwd: tempDir }),
      refusedTyped,
    );
    assert.equal(fetchSpy.mock.calls.length, 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('BrowserStack session details lookup has a deadline and fails typed', async () => {
  const lookup = async () =>
    await listBrowserStackCloudArtifacts('browserstack', 'SESSION1', upload);
  // The fetch stays pending until the signal the lookup armed aborts, so only the 15 s deadline
  // can end it; without that deadline the timeout spy is never called and the next assert fails.
  const deadline = new AbortController();
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal);
  let started: () => void = () => {};
  const fetchStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  globalThis.fetch = async (_input, init) =>
    await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      started();
    });
  try {
    const pending = lookup();
    await fetchStarted;
    assert.deepEqual(timeoutSpy.mock.calls, [[15_000]]);
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    deadline.abort(timeout);
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.message, 'BrowserStack session details lookup failed.');
      assert.equal(error.cause, timeout);
      return true;
    });
  } finally {
    timeoutSpy.mockRestore();
  }

  const networkFailure = new TypeError('fetch failed');
  globalThis.fetch = async () => {
    throw networkFailure;
  };
  await assert.rejects(
    lookup(),
    (error: unknown) => error instanceof AppError && error.cause === networkFailure,
  );

  for (const body of ['<html>gateway</html>', '[]']) {
    globalThis.fetch = async () => new Response(body, { status: 200 });
    await assert.rejects(lookup(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.details?.status, 200);
      return true;
    });
  }
});

test('BrowserStack session details keep a query on the endpoint override', async () => {
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ automation_session: { video_url: ' ' } }), {
      status: 200,
    });
  };
  const result = await listBrowserStackCloudArtifacts('browserstack', 'SESSION1', {
    ...upload,
    endpoint: 'https://api.example.test/sessions?region=eu',
  });
  assert.deepEqual(calls, ['https://api.example.test/sessions/SESSION1.json?region=eu']);
  assert.equal(result?.status, 'pending');
});

test('BrowserStack canonicalizes the bs:// scheme and refuses an id outside its grammar or a directory', async () => {
  const tempDir = await mkdtempForTest('agent-device-browserstack-ref-');
  const fetched: string[] = [];
  globalThis.fetch = async (input) => {
    fetched.push(String(input));
    return new Response(JSON.stringify({ app_url: 'bs://uploaded' }), { status: 200 });
  };
  const resolve = async (app: string) =>
    await resolveBrowserStackAppReference(app, { ...upload, cwd: tempDir });
  try {
    await fs.mkdir(path.join(tempDir, 'App.app'));
    assert.equal(await resolve('BS://app-id'), 'bs://app-id');
    assert.equal(await resolve('HTTPS://builds.example/App.apk'), 'HTTPS://builds.example/App.apk');
    for (const app of ['bs://', 'bs://a b', 'Bs://a/b']) {
      await assert.rejects(resolve(app), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'INVALID_ARGS');
        assert.equal(error.message, `BrowserStack --provider-app ${app} is not a bs:// app id.`);
        assert.deepEqual(error.details, {
          providerApp: app,
          hint: 'Pass <bs://app-id-or-local-path>.',
        });
        return true;
      });
    }
    await assert.rejects(
      resolve('App.app'),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        /can only upload a regular app file: .*App\.app$/.test(error.message),
    );
    assert.deepEqual(fetched, []);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('cancelling network export aborts the build lookup', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled lookup');
  globalThis.fetch = async (_, init) => {
    controller.abort(reason);
    init?.signal?.throwIfAborted();
    throw new Error('missing cancellation');
  };
  await assert.rejects(
    fetchBrowserStackNetworkLogs('wd-1', { ...NETWORK_LOGS_OPTIONS, signal: controller.signal }),
    (error) => error === reason,
  );
});
