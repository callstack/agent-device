import { once } from 'node:events';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildBundleUrl,
  normalizeBaseUrl,
  resolveRuntimeTransport,
  type MetroBridgeDescriptor,
  type MetroTunnelRequestMessage,
  type MetroTunnelResponseMessage,
} from './metro.ts';

test('public metro entrypoint exposes url and transport helpers', () => {
  assert.equal(normalizeBaseUrl('https://bridge.example.test///'), 'https://bridge.example.test');
  assert.equal(
    buildBundleUrl('https://bridge.example.test/', 'ios'),
    'https://bridge.example.test/index.bundle?platform=ios&dev=true&minify=false',
  );
  assert.deepEqual(
    resolveRuntimeTransport({
      platform: 'ios',
      bundleUrl: 'https://10.0.0.10:8082/index.bundle?platform=ios',
    }),
    {
      host: '10.0.0.10',
      port: 8082,
      scheme: 'https',
    },
  );
});

test('public metro entrypoint does not expose runtime hint builders', async () => {
  const metro = (await import('./metro.ts')) as Record<string, unknown>;

  assert.equal(metro.buildIosRuntimeHints, undefined);
  assert.equal(metro.buildAndroidRuntimeHints, undefined);
});

// Type-only contract fixtures — these verify that the public subpath types remain structurally
// stable. A rename or breaking shape change will fail the compile, not a runtime assertion.
({
  enabled: true,
  base_url: 'https://bridge.example.test',
  ios_runtime: {
    metro_host: 'runtime-1.metro.agent-device.dev',
    metro_port: 443,
    metro_bundle_url: 'https://runtime-1.metro.agent-device.dev/index.bundle?platform=ios',
  },
  android_runtime: {
    metro_host: 'bridge.example.test',
    metro_port: 443,
    metro_bundle_url:
      'https://bridge.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android',
  },
  upstream: { bundle_url: 'http://127.0.0.1:8081/index.bundle?platform=ios' },
  probe: { reachable: true, status_code: 200, latency_ms: 4, detail: 'ok' },
}) satisfies MetroBridgeDescriptor;

({
  type: 'ws-frame',
  streamId: 'stream-1',
  dataBase64: 'aGVsbG8=',
  binary: false,
}) satisfies MetroTunnelRequestMessage;

({
  type: 'http-response',
  requestId: 'req-1',
  status: 200,
  headers: { 'content-type': 'application/json' },
}) satisfies MetroTunnelResponseMessage;

test('public prepareMetroRuntime runs without a daemon or CLI host around it', async () => {
  const { prepareMetroRuntime } = await import('./metro.ts');

  await assert.rejects(
    prepareMetroRuntime({}, { env: {}, cwd: process.cwd() }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_ARGS',
  );
});

test('public Metro preparation resolves concurrent runtime files against each explicit cwd', async () => {
  const { prepareMetroRuntime } = await import('./metro.ts');
  const { createServer } = await import('node:http');
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { mkdtempForTestSync, closeLoopbackServer } = await import('@agent-device/test-kit');
  const server = createServer((_req, res) => {
    res.setHeader('X-React-Native-Project-Root', join(roots[0]!, '..'));
    res.end('packager-status:running');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const roots = [mkdtempForTestSync('sdk-metro-first-'), mkdtempForTestSync('sdk-metro-second-')];
  try {
    const results = await Promise.all(
      roots.map((cwd) =>
        prepareMetroRuntime(
          {
            kind: 'react-native',
            publicBaseUrl: `http://127.0.0.1:${address.port}`,
            metroPort: address.port,
            installDependenciesIfNeeded: false,
            runtimeFilePath: 'runtime.json',
          },
          { env: {}, cwd },
        ),
      ),
    );
    for (const [index, result] of results.entries()) {
      const runtimePath = join(roots[index]!, 'runtime.json');
      assert.equal(result.projectRoot, roots[index]);
      assert.equal(result.runtimeFilePath, runtimePath);
      assert.equal(JSON.parse(readFileSync(runtimePath, 'utf8')).reused, true);
    }
  } finally {
    await closeLoopbackServer(server);
  }
});
