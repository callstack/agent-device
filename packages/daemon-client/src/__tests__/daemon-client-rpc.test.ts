import { createTestHostEnvironment } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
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
