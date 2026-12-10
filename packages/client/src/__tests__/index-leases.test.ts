import { AppError } from '@agent-device/kernel/errors';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createAgentDeviceClient } from '../index.ts';
import { createClientTransport } from '@agent-device/test-kit';

test('lease allocation carries the TestMu device type to the provider flags', async () => {
  const setup = createClientTransport(async (req) => ({
    ok: true,
    data: {
      lease: {
        leaseId: 'lease-new',
        tenantId: req.meta?.tenantId,
        runId: req.meta?.runId,
        backend: req.meta?.leaseBackend,
      },
    },
  }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  await client.leases.allocate({
    tenant: 'testmu',
    runId: 'remote-run',
    leaseBackend: 'ios-instance',
    leaseProvider: 'testmu',
    platform: 'ios',
    device: 'iPhone 16',
    providerOsVersion: '18',
    providerDeviceType: 'real',
    providerApp: 'lt://APP1',
  });

  assert.equal(setup.calls[0]?.command, 'lease_allocate');
  assert.equal(setup.calls[0]?.flags?.providerDeviceType, 'real');
  assert.equal(setup.calls[0]?.flags?.providerOsVersion, '18');
});

test('lease allocation sends the device spec and returns the device the backend granted', async () => {
  const setup = createClientTransport(async (req) => ({
    ok: true,
    data: {
      lease: {
        leaseId: 'lease-spec',
        tenantId: req.meta?.tenantId,
        runId: req.meta?.runId,
        backend: req.meta?.leaseBackend,
        deviceKey: 'android:mobile:emulator-5554',
        device: { model: 'Pixel 9', osVersion: '34', imageTag: 'google_apis', physical: false },
      },
    },
  }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  const lease = await client.leases.allocate({
    tenant: 'proxy',
    runId: 'proxy-run',
    leaseBackend: 'android-instance',
    leaseProvider: 'proxy',
    platform: 'android',
    osVersion: '34',
    imageTag: 'google_apis',
    physical: true,
  });

  assert.equal(setup.calls[0]?.flags?.osVersion, '34');
  assert.equal(setup.calls[0]?.flags?.imageTag, 'google_apis');
  assert.equal(setup.calls[0]?.flags?.physical, true);
  assert.deepEqual(lease.device, {
    model: 'Pixel 9',
    osVersion: '34',
    imageTag: 'google_apis',
    physical: false,
  });
});

test('lease allocation sends the iOS simulator mode and feature names and returns the granted mode', async () => {
  const device = {
    model: 'iPhone 17 Pro',
    osVersion: '26.2',
    deviceMode: 'full',
    physical: false,
    needs: ['future-feature', 'push'],
  };
  const setup = createClientTransport(async (req) => ({
    ok: true,
    data: {
      lease: {
        leaseId: 'lease-mode',
        tenantId: req.meta?.tenantId,
        runId: req.meta?.runId,
        backend: req.meta?.leaseBackend,
        deviceKey: 'ios:mobile:SIM-1',
        device,
      },
    },
  }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  const lease = await client.leases.allocate({
    tenant: 'proxy',
    runId: 'proxy-run',
    leaseBackend: 'ios-instance',
    leaseProvider: 'proxy',
    platform: 'ios',
    deviceMode: 'slim',
    deviceNeeds: ['push', 'future-feature'],
  });

  assert.equal(setup.calls[0]?.flags?.deviceMode, 'slim');
  assert.deepEqual(setup.calls[0]?.flags?.deviceNeeds, ['push', 'future-feature']);
  assert.deepEqual(lease.device, device);
});

test.each([
  { reused: false, device: undefined, reason: 'device-spec-unsupported', released: true },
  { reused: true, device: undefined, reason: 'device-spec-unsupported', released: false },
  { reused: undefined, device: undefined, reason: 'device-spec-unsupported', released: false },
  {
    reused: true,
    device: { model: 'iPhone', osVersion: '26', physical: false, needs: ['push'] },
    reason: 'CONNECTION_DEVICE_CONFLICT',
    released: false,
  },
])(
  'SDK lease allocation refuses missing or mismatched feature confirmation: $reason, reused=$reused',
  async ({ reused, device, reason, released }) => {
    const setup = createClientTransport(async (req) => {
      if (req.command === 'lease_release') {
        assert.equal(req.meta?.leaseId, 'lease-needs');
        assert.equal(req.meta?.deviceKey, 'ios:mobile:SIM-1');
        assert.equal(req.flags?.deviceNeeds, undefined);
        return { ok: true, data: { released: true } };
      }
      assert.equal(req.command, 'lease_allocate');
      return {
        ok: true,
        data: {
          ...(reused === undefined ? {} : { reused }),
          lease: {
            leaseId: 'lease-needs',
            tenantId: req.meta?.tenantId,
            runId: req.meta?.runId,
            backend: req.meta?.leaseBackend,
            deviceKey: 'ios:mobile:SIM-1',
            device,
          },
        },
      };
    });
    const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
    await assert.rejects(
      client.leases.allocate({
        tenant: 'proxy',
        runId: 'proxy-run',
        leaseBackend: 'ios-instance',
        leaseProvider: 'proxy',
        platform: 'ios',
        deviceNeeds: ['photos'],
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === reason &&
        (released ? error.details.released === true : error.details.released === undefined),
    );
    assert.deepEqual(
      setup.calls.map((call) => call.command),
      released ? ['lease_allocate', 'lease_release'] : ['lease_allocate'],
    );
  },
);

test('SDK lease allocation rejects a sparse feature list before transport', async () => {
  const setup = createClientTransport(async () => {
    throw new Error('transport must not run');
  });
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
  await assert.rejects(
    client.leases.allocate({
      tenant: 'proxy',
      runId: 'proxy-run',
      deviceNeeds: new Array<string>(1),
    }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'device-spec-invalid',
  );
  assert.equal(setup.calls.length, 0);
});

test('ordinary SDK app commands refuse deviceNeeds before transport', async () => {
  const setup = createClientTransport(async () => {
    throw new Error('transport must not run');
  });
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
  const input = { app: 'MyApp', appPath: 'MyApp.app', deviceNeeds: ['photos'] };
  for (const command of ['open', 'install', 'reinstall', 'uninstall'] as const) {
    await assert.rejects(
      client.apps[command](input),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        /during lease allocation/.test(error.message),
    );
  }
  assert.equal(setup.calls.length, 0);
});

test('lease allocation preserves a padded baseline name in the request and granted device', async () => {
  const device = {
    model: 'iPhone 17 Pro',
    osVersion: '26.2',
    physical: false,
    baseline: { name: ' logged-in ', version: 2 },
  };
  const setup = createClientTransport(async (req) => ({
    ok: true,
    data: {
      lease: {
        leaseId: 'lease-baseline',
        tenantId: req.meta?.tenantId,
        runId: req.meta?.runId,
        backend: req.meta?.leaseBackend,
        deviceKey: 'ios:mobile:SIM-1',
        device,
      },
    },
  }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  const lease = await client.leases.allocate({
    tenant: 'proxy',
    runId: 'proxy-run',
    leaseBackend: 'ios-instance',
    leaseProvider: 'proxy',
    platform: 'ios',
    deviceBaseline: ' logged-in ',
  });

  assert.equal(setup.calls[0]?.flags?.deviceBaseline, ' logged-in ');
  assert.deepEqual(lease.device, device);
});
