import { createTestHostEnvironment, mkdtempForTest } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { DAEMON_REQUEST_MAX_BYTES } from '@agent-device/contracts/daemon-http';
import {
  buildHttpRpcPayload,
  handleDaemonHttpResponseBody,
  refuseOversizedDaemonRequest,
} from '../daemon-client-rpc.ts';

test('lease allocation transports an optional initial provider app', () => {
  const payload = buildHttpRpcPayload(
    {
      token: 'daemon-token',
      session: 'qa-android',
      command: 'lease_allocate',
      positionals: [],
      flags: { providerApp: 'Example.apk' },
      meta: {
        requestId: 'lease-req',
        tenantId: 'acme',
        runId: 'run-123',
        leaseBackend: 'android-instance',
        leaseTtlMs: 30_000,
      },
    },
    { includeTokenParam: false },
  );

  assert.equal(payload.method, 'agent_device.lease.allocate');
  assert.deepEqual(payload.params, {
    session: 'qa-android',
    tenantId: 'acme',
    runId: 'run-123',
    ttlMs: 30_000,
    backend: 'android-instance',
    providerApp: 'Example.apk',
  });
});

test('lease allocation transports a caller-chosen lease id', () => {
  const payload = buildHttpRpcPayload(
    {
      token: 'daemon-token',
      session: 'default',
      command: 'lease_allocate',
      positionals: [],
      meta: {
        requestId: 'lease-req',
        tenantId: 'proxy',
        runId: 'proxy-client-1',
        leaseId: 'abcdef0123456789abcdef0123456789',
      },
    },
    { includeTokenParam: false },
  );

  assert.deepEqual(payload.params, {
    session: 'default',
    tenantId: 'proxy',
    runId: 'proxy-client-1',
    leaseId: 'abcdef0123456789abcdef0123456789',
  });
});

test('lease allocation transports the provider configuration the session needs (#2494)', () => {
  const payload = buildHttpRpcPayload(
    {
      token: 'daemon-token',
      session: 'qa-ios',
      command: 'lease_allocate',
      positionals: [],
      flags: {
        platform: 'ios',
        device: 'iPhone 15',
        providerApp: 'bs://app-id',
        providerOsVersion: '17',
        providerDeviceType: 'real',
        providerProject: 'MyProject',
        providerBuild: 'Build-2026-09-11',
        providerSessionName: 'smoke — iOS',
        providerDeviceOrientation: 'portrait',
        providerNoResignApp: true,
      },
      meta: {
        requestId: 'lease-req',
        tenantId: 'acme',
        runId: 'run-123',
        leaseBackend: 'ios-instance',
        leaseProvider: 'browserstack',
      },
    },
    { includeTokenParam: false },
  );

  assert.deepEqual(payload.params, {
    session: 'qa-ios',
    tenantId: 'acme',
    runId: 'run-123',
    backend: 'ios-instance',
    leaseProvider: 'browserstack',
    platform: 'ios',
    device: 'iPhone 15',
    providerApp: 'bs://app-id',
    providerOsVersion: '17',
    providerDeviceType: 'real',
    providerProject: 'MyProject',
    providerBuild: 'Build-2026-09-11',
    providerSessionName: 'smoke — iOS',
    providerDeviceOrientation: 'portrait',
    providerNoResignApp: true,
  });
});

test('lease allocation carries the device selectors a proxy daemon picks by', () => {
  const payload = buildHttpRpcPayload(
    {
      token: 'daemon-token',
      session: 'adc-proxy',
      command: 'lease_allocate',
      positionals: [],
      flags: {
        platform: 'ios',
        target: 'tv',
        device: 'Apple TV',
        udid: 'SIM-1',
        serial: 'S-1',
        iosSimulatorDeviceSet: '/sims',
        androidDeviceAllowlist: 'S-1',
      },
      meta: { requestId: 'lease-req', tenantId: 'proxy', runId: 'proxy-client-1' },
    },
    { includeTokenParam: false },
  );

  assert.deepEqual(payload.params, {
    session: 'adc-proxy',
    tenantId: 'proxy',
    runId: 'proxy-client-1',
    platform: 'ios',
    target: 'tv',
    device: 'Apple TV',
    udid: 'SIM-1',
    serial: 'S-1',
    iosSimulatorDeviceSet: '/sims',
    androidDeviceAllowlist: 'S-1',
  });
});

test('HTTP RPC errors sanitize an untrusted cause before rehydration', () => {
  const secret = 'adc_agent_remote-secret';
  const oversizedCode = `apiKey=${secret} ${'c'.repeat(500)}`;
  const message =
    `download https://user:pass@example.test/app?token=${secret} failed: bearer ${secret} ` +
    'x'.repeat(500);
  let rejected: unknown;

  handleDaemonHttpResponseBody(
    JSON.stringify({
      error: {
        data: {
          code: 'COMMAND_FAILED',
          message: 'remote download failed',
          cause: { code: oversizedCode, message },
        },
      },
    }),
    {
      host: createTestHostEnvironment(),
      info: { token: 'daemon-token', pid: 1 },
      req: {
        command: 'apps_install_source',
        positionals: [],
        token: 'daemon-token',
        session: 'test-session',
      },
      stateDir: '/tmp/agent-device-test',
      resolve: () => undefined,
      reject: (error) => {
        rejected = error;
      },
    },
  );

  assert.ok(rejected instanceof AppError);
  const cause = rejected.cause as { code?: string; message: string } | undefined;
  assert.ok(cause);
  assert.equal(JSON.stringify(cause).includes(secret), false);
  assert.match(cause.message, /REDACTED/);
  assert.equal(cause.message.length, 400);
  assert.match(cause.message, /<truncated>$/);
  assert.match(cause.code ?? '', /^apiKey=\[REDACTED\]/);
  assert.equal(cause.code?.length, 400);
  assert.match(cause.code ?? '', /<truncated>$/);
});

test('HTTP RPC errors keep a supportedOn list in details and a legacy string at the top', () => {
  const rehydrate = (data: Record<string, unknown>) => {
    let rejected: unknown;
    handleDaemonHttpResponseBody(JSON.stringify({ error: { data } }), {
      host: createTestHostEnvironment(),
      info: { token: 'daemon-token', pid: 1 },
      req: { command: 'perf', positionals: ['frames'], token: 'daemon-token', session: 's' },
      stateDir: '/tmp/agent-device-test',
      resolve: () => undefined,
      reject: (error) => {
        rejected = error;
      },
    });
    assert.ok(rejected instanceof AppError);
    return rejected;
  };
  const listed = rehydrate({
    code: 'UNSUPPORTED_OPERATION',
    message: 'perf is not supported on this device',
    hint: 'perf frames is available on local Android and Limrun Android.',
    details: {
      reason: 'unsupported-provider-mode',
      supportedOn: ['local Android', 'Limrun Android'],
    },
  });
  assert.deepEqual(listed.details?.supportedOn, ['local Android', 'Limrun Android']);
  assert.equal(
    listed.details?.hint,
    'perf frames is available on local Android and Limrun Android.',
  );
  const legacy = rehydrate({
    code: 'UNSUPPORTED_PLATFORM',
    message: 'Apple tools are only available on macOS',
    supportedOn: 'macOS',
  });
  assert.equal(legacy.details?.supportedOn, 'macOS');
});

test('lease allocation carries the device spec a proxy backend picks by', () => {
  const payload = buildHttpRpcPayload(
    {
      token: 'daemon-token',
      session: 'adc-proxy',
      command: 'lease_allocate',
      positionals: [],
      flags: {
        platform: 'android',
        osVersion: '>=34',
        imageTag: 'google_apis_playstore',
        physical: true,
      },
      meta: { requestId: 'lease-req', tenantId: 'proxy', runId: 'proxy-run' },
    },
    { includeTokenParam: false },
  );

  assert.equal(payload.method, 'agent_device.lease.allocate');
  assert.deepEqual(payload.params, {
    session: 'adc-proxy',
    tenantId: 'proxy',
    runId: 'proxy-run',
    platform: 'android',
    osVersion: '>=34',
    imageTag: 'google_apis_playstore',
    physical: true,
  });
});

test('the pre-send size refusal proves the request never left', () => {
  assert.throws(
    () => refuseOversizedDaemonRequest('x'.repeat(DAEMON_REQUEST_MAX_BYTES + 1), 'req-big'),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'daemon_request_too_large' &&
      error.details?.dispatched === 'no',
  );
});

test('local dual-mode HTTP debug_crashes downloads staged reports from loopback httpPort with token', async () => {
  const outDir = await mkdtempForTest('agent-device-local-http-crashes-');
  const seenAuth: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    const hasToken =
      req.headers.authorization === 'Bearer loop-token' ||
      req.headers['x-agent-device-token'] === 'loop-token';
    if (req.url === '/artifacts/art-1' && hasToken) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('{"bug_type":"298"}\n');
      return;
    }
    res.writeHead(404);
    res.end(`not found: ${req.url}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      handleDaemonHttpResponseBody(
        JSON.stringify({
          result: {
            ok: true,
            data: {
              kind: 'debugCrashes',
              platform: 'apple',
              deviceId: 'PHYS-UDID-1',
              matchedCount: 1,
              pulledCount: 1,
              reports: [
                {
                  name: 'JetsamEvent-1.ips',
                  relativePath: 'Retired/JetsamEvent-1.ips',
                  category: 'jetsam',
                },
              ],
              artifacts: [
                {
                  field: 'crashReport',
                  artifactId: 'art-1',
                  fileName: 'Retired/JetsamEvent-1.ips',
                },
              ],
              message: 'Pulled 1 crash report',
            },
          },
        }),
        {
          info: { pid: 1, port: 0, httpPort: port, token: 'loop-token', transport: 'dual' },
          req: {
            token: 'loop-token',
            session: 's',
            command: 'debug_crashes',
            positionals: [],
            flags: {},
            meta: { requestId: 'req-http-loop', clientArtifactPaths: { outDir } },
          },
          stateDir: outDir,
          host: createTestHostEnvironment(),
          resolve: (value) => resolve(value as Record<string, unknown>),
          reject,
        },
      );
    });
    const expectedPath = path.join(await fs.realpath(outDir), 'Retired', 'JetsamEvent-1.ips');
    assert.equal(response.ok, true);
    const data = response.data as { reports: Array<{ localPath?: string }> };
    assert.equal(data.reports[0]?.localPath, expectedPath);
    assert.equal(await fs.readFile(expectedPath, 'utf8'), '{"bug_type":"298"}\n');
    assert.ok(seenAuth.includes('Bearer loop-token'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
