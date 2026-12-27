import { afterEach, expect, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { AppError } from '@agent-device/kernel/errors';

vi.mock('../companion/client-metro-companion.ts', () => ({
  ensureMetroCompanion: vi.fn(),
}));

import { ensureMetroCompanion } from '../companion/client-metro-companion.ts';
import { prepareMetroRuntime } from './client-metro.ts';

const TEST_BRIDGE_SCOPE = {
  tenantId: 'tenant-1',
  runId: 'run-1',
  leaseId: 'lease-1',
};

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

test('prepareMetroRuntime starts the local companion only after bridge setup needs it', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-metro-companion-');
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'metro-auto-companion-test',
      private: true,
      dependencies: {
        'react-native': '0.0.0-test',
      },
    }),
  );

  vi.mocked(ensureMetroCompanion).mockResolvedValue({
    pid: 123,
    spawned: true,
    statePath: path.join(projectRoot, '.agent-device', 'metro-companion.json'),
    logPath: path.join(projectRoot, '.agent-device', 'metro-companion.log'),
  });

  const fetchMock = vi.fn();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-React-Native-Project-Root': projectRoot }),
    text: async () => 'packager-status:running',
  });
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ ok: false, error: 'Metro companion is not connected' }),
  });
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        data: {
          enabled: true,
          base_url: 'https://proxy.example.test',
          status_url: 'https://proxy.example.test/status',
          bundle_url: 'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
          ios_runtime: {
            metro_host: 'runtime-1.metro.agent-device.dev',
            metro_port: 443,
            metro_bundle_url: 'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
          },
          android_runtime: {
            metro_host: 'proxy.example.test',
            metro_port: 443,
            metro_bundle_url:
              'https://proxy.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android',
          },
          upstream: {
            bundle_url:
              'https://public.example.test/index.bundle?platform=ios&dev=true&minify=false',
            host: '127.0.0.1',
            port: 8081,
            status_url: 'http://127.0.0.1:8081/status',
          },
          probe: {
            reachable: true,
            status_code: 200,
            latency_ms: 5,
            detail: 'ok',
          },
        },
      }),
  });
  vi.stubGlobal('fetch', fetchMock);

  try {
    const result = await prepareMetroRuntime(
      {
        projectRoot,
        proxyBaseUrl: 'https://proxy.example.test',
        proxyBearerToken: 'shared-token',
        bridgeScope: TEST_BRIDGE_SCOPE,
        metroPort: 8081,
        reuseExisting: true,
        installDependenciesIfNeeded: false,
      },
      createTestHostEnvironment(),
    );

    assert.equal(result.started, false);
    assert.equal(result.reused, true);
    assert.equal(result.bridge?.enabled, true);
    assert.equal(
      result.iosRuntime.bundleUrl,
      'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
    );
    assert.equal(result.iosRuntime.metroHost, 'runtime-1.metro.agent-device.dev');
    assert.equal(result.iosRuntime.metroPort, 443);
    assert.equal(
      result.androidRuntime.bundleUrl,
      'https://proxy.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android',
    );
    assert.equal(vi.mocked(ensureMetroCompanion).mock.calls.length, 1);
    assert.deepEqual(vi.mocked(ensureMetroCompanion).mock.calls[0]?.[0], {
      projectRoot,
      serverBaseUrl: 'https://proxy.example.test',
      bearerToken: 'shared-token',
      bridgeScope: TEST_BRIDGE_SCOPE,
      localBaseUrl: 'http://127.0.0.1:8081',
      launchUrl: undefined,
      profileKey: undefined,
      consumerKey: undefined,
      env: { ...process.env },
      cwd: process.cwd(),
    });
    assert.equal(fetchMock.mock.calls.length, 3);
    assert.equal(fetchMock.mock.calls[1]?.[0], 'https://proxy.example.test/api/metro/bridge');
    assert.equal(fetchMock.mock.calls[2]?.[0], 'https://proxy.example.test/api/metro/bridge');
    assert.deepEqual(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)), {
      tenantId: 'tenant-1',
      runId: 'run-1',
      leaseId: 'lease-1',
      timeout_ms: 10000,
    });
    assert.deepEqual(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)), {
      tenantId: 'tenant-1',
      runId: 'run-1',
      leaseId: 'lease-1',
      timeout_ms: 10000,
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('prepareMetroRuntime rejects bridged descriptors without iOS bundle URLs', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-metro-descriptor-');
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'metro-descriptor-test',
      private: true,
      dependencies: {
        'react-native': '0.0.0-test',
      },
    }),
  );

  const fetchMock = vi.fn();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-React-Native-Project-Root': projectRoot }),
    text: async () => 'packager-status:running',
  });
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        data: {
          enabled: true,
          base_url: 'https://proxy.example.test',
          status_url: 'https://proxy.example.test/status',
          bundle_url: 'https://proxy.example.test/index.bundle?platform=ios',
          ios_runtime: {},
          android_runtime: {
            metro_bundle_url:
              'https://proxy.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android',
          },
          upstream: {
            bundle_url:
              'https://public.example.test/index.bundle?platform=ios&dev=true&minify=false',
          },
          probe: {
            reachable: true,
            status_code: 200,
            latency_ms: 5,
            detail: 'ok',
          },
        },
      }),
  });
  vi.stubGlobal('fetch', fetchMock);

  try {
    await assert.rejects(
      () =>
        prepareMetroRuntime(
          {
            projectRoot,
            proxyBaseUrl: 'https://proxy.example.test',
            proxyBearerToken: 'shared-token',
            bridgeScope: TEST_BRIDGE_SCOPE,
            metroPort: 8081,
            reuseExisting: true,
            installDependenciesIfNeeded: false,
          },
          createTestHostEnvironment(),
        ),
      /bridge descriptor is missing ios_runtime\.metro_bundle_url/,
    );
    assert.equal(vi.mocked(ensureMetroCompanion).mock.calls.length, 0);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('prepareMetroRuntime preserves the initial bridge error and companion stop verdict', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-metro-companion-error-');
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'metro-auto-companion-error-test',
      private: true,
      dependencies: {
        'react-native': '0.0.0-test',
      },
    }),
  );

  vi.mocked(ensureMetroCompanion).mockRejectedValue(
    // A companion stop that could not confirm the exit arrives typed, and the wrapper flattens the
    // message into a `bridgeError=` fragment: the verdict has to travel in `details` to be usable.
    // The companion's own artifact paths and advice travel beside it, and must not be forwarded:
    // they describe a file this caller did not ask about.
    new AppError('COMMAND_FAILED', 'companion startup failed', {
      reason: 'signal-failed',
      signal: 'SIGTERM',
      errno: 'EPERM',
      pid: 4101,
      statePath: '/tmp/project/.agent-device/metro-companion.json',
      logPath: '/tmp/project/.agent-device/metro-companion.log',
      hint: 'a retry acts on that same companion',
    }),
  );

  const fetchMock = vi.fn();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-React-Native-Project-Root': projectRoot }),
    text: async () => 'packager-status:running',
  });
  fetchMock.mockRejectedValueOnce(new Error('initial bridge auth failed'));
  vi.stubGlobal('fetch', fetchMock);

  try {
    await assert.rejects(
      () =>
        prepareMetroRuntime(
          {
            projectRoot,
            publicBaseUrl: 'https://public.example.test',
            proxyBaseUrl: 'https://proxy.example.test',
            proxyBearerToken: 'shared-token',
            bridgeScope: TEST_BRIDGE_SCOPE,
            metroPort: 8081,
            reuseExisting: true,
            installDependenciesIfNeeded: false,
            probeTimeoutMs: 10,
          },
          createTestHostEnvironment(),
        ),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /bridgeError=companion startup failed/);
        assert.match(error.message, /initialBridgeError=initial bridge auth failed/);
        assert.doesNotMatch(error.message, /metroCompanionLog=/);
        const details = (error as AppError).details;
        assert.equal(details?.reason, 'signal-failed');
        assert.equal(details?.signal, 'SIGTERM');
        assert.equal(details?.errno, 'EPERM');
        assert.equal(details?.pid, 4101);
        assert.equal(details?.statePath, undefined);
        assert.equal(details?.logPath, undefined);
        assert.equal(details?.hint, undefined);
        return true;
      },
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('prepareMetroRuntime fails fast when initial bridge failure is non-retryable', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-metro-companion-401-');
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'metro-initial-bridge-non-retryable-test',
      private: true,
      dependencies: {
        'react-native': '0.0.0-test',
      },
    }),
  );

  const fetchMock = vi.fn();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-React-Native-Project-Root': projectRoot }),
    text: async () => 'packager-status:running',
  });
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 401,
    text: async () => JSON.stringify({ ok: false, error: 'invalid scope' }),
  });
  vi.stubGlobal('fetch', fetchMock);

  try {
    await assert.rejects(
      () =>
        prepareMetroRuntime(
          {
            projectRoot,
            publicBaseUrl: 'https://public.example.test',
            proxyBaseUrl: 'https://proxy.example.test',
            proxyBearerToken: 'shared-token',
            bridgeScope: TEST_BRIDGE_SCOPE,
            metroPort: 8081,
            reuseExisting: true,
            installDependenciesIfNeeded: false,
            probeTimeoutMs: 10,
          },
          createTestHostEnvironment(),
        ),
      /\/api\/metro\/bridge failed \(401\)/,
    );
    assert.equal(vi.mocked(ensureMetroCompanion).mock.calls.length, 0);
    assert.equal(fetchMock.mock.calls.length, 2);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('prepareMetroRuntime fails fast on non-retryable bridge errors after companion startup', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-metro-companion-401-');
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'metro-auto-companion-non-retryable-test',
      private: true,
      dependencies: {
        'react-native': '0.0.0-test',
      },
    }),
  );

  vi.mocked(ensureMetroCompanion).mockResolvedValue({
    pid: 123,
    spawned: true,
    statePath: path.join(projectRoot, '.agent-device', 'metro-companion.json'),
    logPath: path.join(projectRoot, '.agent-device', 'metro-companion.log'),
  });

  const fetchMock = vi.fn();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-React-Native-Project-Root': projectRoot }),
    text: async () => 'packager-status:running',
  });
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ ok: false, error: 'Metro companion is not connected' }),
  });
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 401,
    text: async () => JSON.stringify({ ok: false, error: 'invalid token' }),
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();

  try {
    let settled: unknown = 'pending';
    const preparePromise = prepareMetroRuntime(
      {
        projectRoot,
        publicBaseUrl: 'https://public.example.test',
        proxyBaseUrl: 'https://proxy.example.test',
        proxyBearerToken: 'shared-token',
        bridgeScope: TEST_BRIDGE_SCOPE,
        metroPort: 8081,
        reuseExisting: true,
        installDependenciesIfNeeded: false,
        probeTimeoutMs: 10,
      },
      createTestHostEnvironment(),
    );
    void preparePromise.then(
      () => {
        settled = 'resolved';
      },
      (error) => {
        settled = error;
      },
    );

    await vi.advanceTimersByTimeAsync(1);

    assert.notEqual(settled, 'pending');
    assert(settled instanceof Error);
    assert.match(settled.message, /bridgeError=\/api\/metro\/bridge failed \(401\)/);
    assert.match(settled.message, /initialBridgeError=\/api\/metro\/bridge failed \(409\)/);
    assert.match(settled.message, /metroCompanionLog=.*metro-companion\.log/);
    assert.equal(fetchMock.mock.calls.length, 3);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('prepareMetroRuntime retries malformed retryable bridge responses after companion startup', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-metro-companion-html-');
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'metro-auto-companion-html-test',
      private: true,
      dependencies: {
        'react-native': '0.0.0-test',
      },
    }),
  );

  vi.mocked(ensureMetroCompanion).mockResolvedValue({
    pid: 123,
    spawned: true,
    statePath: path.join(projectRoot, '.agent-device', 'metro-companion.json'),
    logPath: path.join(projectRoot, '.agent-device', 'metro-companion.log'),
  });

  const fetchMock = vi.fn();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-React-Native-Project-Root': projectRoot }),
    text: async () => 'packager-status:running',
  });
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ ok: false, error: 'Metro companion is not connected' }),
  });
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 503,
    text: async () => '<html>upstream unavailable</html>',
  });
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        data: {
          enabled: true,
          base_url: 'https://proxy.example.test',
          status_url: 'https://proxy.example.test/status',
          bundle_url: 'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
          ios_runtime: {
            metro_host: 'runtime-1.metro.agent-device.dev',
            metro_port: 443,
            metro_bundle_url: 'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
          },
          android_runtime: {
            metro_host: 'proxy.example.test',
            metro_port: 443,
            metro_bundle_url:
              'https://proxy.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android',
          },
          upstream: {
            bundle_url:
              'https://public.example.test/index.bundle?platform=ios&dev=true&minify=false',
          },
          probe: {
            reachable: true,
            status_code: 200,
            latency_ms: 5,
            detail: 'ok',
          },
        },
      }),
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();

  try {
    const preparePromise = prepareMetroRuntime(
      {
        projectRoot,
        publicBaseUrl: 'https://public.example.test',
        proxyBaseUrl: 'https://proxy.example.test',
        proxyBearerToken: 'shared-token',
        bridgeScope: TEST_BRIDGE_SCOPE,
        metroPort: 8081,
        reuseExisting: true,
        installDependenciesIfNeeded: false,
        probeTimeoutMs: 10,
      },
      createTestHostEnvironment(),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    const result = await preparePromise;

    assert.equal(result.bridge?.enabled, true);
    assert.equal(
      result.iosRuntime.bundleUrl,
      'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
    );
    assert.equal(result.iosRuntime.metroHost, 'runtime-1.metro.agent-device.dev');
    assert.equal(result.iosRuntime.metroPort, 443);
    assert.equal(fetchMock.mock.calls.length, 4);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test.each([
  ['refuses', {}, false],
  ['honors the host override for', { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' }, true],
] as const)('prepareMetroRuntime %s a plain http bridge', async (_label, env, allowed) => {
  const projectRoot = mkdtempForTestSync('agent-device-metro-transport-');
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({ name: 'metro-transport-test', dependencies: { 'react-native': '0' } }),
  );
  const authorization: Array<string | null> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/status'))
        return new Response('packager-status:running', {
          headers: { 'X-React-Native-Project-Root': projectRoot },
        });
      authorization.push(new Headers(init?.headers).get('authorization'));
      return new Response('{}', { status: 401 });
    }),
  );

  try {
    await assert.rejects(
      prepareMetroRuntime(
        {
          projectRoot,
          proxyBaseUrl: 'http://bridge.example.test',
          proxyBearerToken: 'shared-token',
          bridgeScope: TEST_BRIDGE_SCOPE,
          reuseExisting: true,
          installDependenciesIfNeeded: false,
        },
        createTestHostEnvironment({ env }),
      ),
      allowed
        ? /401/
        : (error: unknown) =>
            error instanceof AppError &&
            error.code === 'INVALID_ARGS' &&
            error.message ===
              'Refusing to send a credential in cleartext to http://bridge.example.test.' &&
            error.details?.reason === 'insecure_credential_transport',
    );
  } finally {
    vi.unstubAllGlobals();
  }

  assert.deepEqual(authorization, allowed ? ['Bearer shared-token'] : []);
});

test('prepare refuses a different project before publishing the bridge', async () => {
  const projectRoot = mkdtempForTestSync('metro-wrong-root-');
  const probe = vi.fn(
    async () =>
      new Response('packager-status:running', {
        headers: { 'X-React-Native-Project-Root': path.join(projectRoot, '..', 'other-project') },
      }),
  );
  vi.stubGlobal('fetch', probe);
  try {
    await expect(
      prepareMetroRuntime(
        {
          projectRoot,
          kind: 'react-native',
          metroPort: 8085,
          installDependenciesIfNeeded: false,
          publicBaseUrl: 'https://metro.example.test',
        },
        { cwd: projectRoot, env: {} },
      ),
    ).rejects.toThrow(/Cannot verify Metro/);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(ensureMetroCompanion).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
