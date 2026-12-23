import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { RuntimeOperationName } from '@agent-device/contracts/runtime-operation-names';
import { createProviderDeviceRuntimeRequestProviders } from '../../../src/provider-device-runtime.ts';
import type { DeviceLease } from '@agent-device/contracts/device';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import {
  createProviderScenarioHarness,
  withProviderScenarioResource,
  withProviderScenarioTempDir,
} from './harness.ts';
import {
  FAKE_PROVIDER,
  type FakeProviderCall,
  FakeProviderDeviceRuntime,
  createFakeProviderWorld,
  createProviderScenarioLifecycleModule,
  iosLeaseFlags,
  iosLeaseMeta,
  leaseFlags,
  leaseMeta,
} from './provider-device-runtime.fixtures.ts';
import { runProviderScenario, type ProviderScenarioStep } from './scenario.ts';

const DEVTOOLS_PORT_REVERSE = { devicePort: 8097, hostPort: 8097, portReverseName: 'devtools' };

test('Provider-backed scenario composes lease, inventory, dispatch, and port reverse providers', async () => {
  await withProviderScenarioResource(createFakeProviderWorld, async ({ daemon, runtime }) => {
    await runFakeProviderScenario(daemon, runtime);
  });
}, 15_000);

test('the daemon requests clipboard facts only for clipboard admission and capabilities', async () => {
  const runtime = new FakeProviderDeviceRuntime('android');
  const providers = createProviderDeviceRuntimeRequestProviders([runtime]);
  const owner = providerRuntimeOwner(FAKE_PROVIDER, 'android');
  const module = createProviderScenarioLifecycleModule(runtime, owner);
  const inspections: (readonly RuntimeOperationName[])[] = [];
  const observed: typeof module = {
    owner,
    async loadRuntime(host) {
      const loaded = await module.loadRuntime(host);
      return {
        ...loaded,
        inspectFacts(device, requested) {
          inspections.push(requested ?? []);
          return loaded.inspectFacts(device, requested);
        },
      };
    },
  };
  const daemon = await createProviderScenarioHarness({
    ...providers,
    deviceInventorySource: providers.deviceInventorySource!,
    platformRuntime: {
      providerRuntimes: [runtime],
      providerModules: [{ runtime, module: observed }],
    },
  });
  try {
    const lease = await allocateFakeProviderLease(daemon);
    const flags = leaseFlags(lease.leaseId);
    const options = { meta: leaseMeta(lease.leaseId) };
    await daemon.callCommand('appstate', [], flags, options);
    expect(inspections.flat()).toContain('appState');
    expect(inspections.flat()).not.toContain('readClipboard');
    expect(inspections.flat()).not.toContain('writeClipboard');
    inspections.length = 0;
    const capabilities = await daemon.callCommand('capabilities', [], flags, options);
    assertRpcOk(capabilities);
    expect(inspections.flat()).toContain('readClipboard');
    expect(inspections.flat()).toContain('writeClipboard');
    for (const action of ['read', 'write']) {
      inspections.length = 0;
      const response = await daemon.callCommand('clipboard', [action], flags, options);
      assertRpcError(response, 500, 'UNSUPPORTED_OPERATION', /clipboard is not supported/);
      expect(inspections).toContainEqual([action + 'Clipboard']);
    }
  } finally {
    await daemon.close();
    await runtime.shutdown();
  }
});

test('provider session retains the allocated device and lease for implicit commands', async () => {
  await withProviderScenarioResource(createFakeProviderWorld, async ({ daemon, runtime }) => {
    const lease = await allocateFakeProviderLease(daemon);
    assertRpcOk(
      await daemon.callCommand('open', ['com.example.demo'], leaseFlags(lease.leaseId), {
        meta: leaseMeta(lease.leaseId),
      }),
    );

    const sessions = await daemon.client().sessions.list({ leaseId: lease.leaseId });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.device.id, runtime.deviceIdForLease(lease.leaseId));

    // The lease owner sends only the lease id: the device and lease labels come from the session.
    const ownerOnly = { meta: { leaseId: lease.leaseId } };
    const click = await daemon.callCommand('click', ['10', '20'], {}, ownerOnly);
    assertRpcOk(click);
    assert.deepEqual(
      runtime.calls.filter((call) => call.type === 'tap').map((call) => call.deviceId),
      [runtime.deviceIdForLease(lease.leaseId)],
    );

    assertRpcOk(await daemon.callCommand('close', [], {}, ownerOnly));
    assert.deepEqual(
      runtime.calls.filter((call) => call.type === 'lease.release').map((call) => call.leaseId),
      [lease.leaseId],
    );
  });
}, 15_000);

test('provider-owned iOS simulators relaunch without local CoreSimulator refresh', async () => {
  await withProviderScenarioResource(
    async () => await createFakeProviderWorld('ios'),
    async ({ daemon, runtime }) => {
      const lease = await allocateIosFakeProviderLease(daemon);
      const flags = iosLeaseFlags(lease.leaseId);
      const options = { meta: iosLeaseMeta(lease.leaseId) };

      assertRpcOk(await daemon.callCommand('open', ['com.example.demo'], flags, options));
      assertRpcOk(
        await daemon.callCommand(
          'open',
          ['com.example.demo'],
          { ...flags, relaunch: true },
          options,
        ),
      );

      assert.deepEqual(
        runtime.calls
          .filter((call) => call.type === 'open' || call.type === 'close')
          .map((call) => [call.type, call.deviceId]),
        [
          ['open', runtime.deviceIdForLease(lease.leaseId)],
          ['close', runtime.deviceIdForLease(lease.leaseId)],
          ['open', runtime.deviceIdForLease(lease.leaseId)],
        ],
      );
    },
  );
});

test('provider-owned iOS keyboard shortcuts deliver the key and modifiers', async () => {
  await withProviderScenarioResource(
    async () => await createFakeProviderWorld('ios'),
    async ({ daemon, runtime }) => {
      const lease = await allocateIosFakeProviderLease(daemon);
      const flags = iosLeaseFlags(lease.leaseId);
      const options = { meta: iosLeaseMeta(lease.leaseId) };
      assertRpcOk(await daemon.callCommand('open', ['com.example.demo'], flags, options));

      assertRpcOk(
        await daemon.callCommand(
          'keyboard',
          ['press', 'f'],
          { ...flags, modifiers: 'command,shift' },
          options,
        ),
      );
      assert.deepEqual(
        runtime.calls.filter((call) => call.type === 'keyboardPress'),
        [
          {
            type: 'keyboardPress',
            deviceId: runtime.deviceIdForLease(lease.leaseId),
            key: 'f',
            modifiers: ['command', 'shift'],
          },
        ],
      );
    },
  );
});

test('provider-owned relaunch refuses launch-console without closing the running app', async () => {
  await withProviderScenarioResource(
    async () => await createFakeProviderWorld('ios'),
    async ({ daemon, runtime }) => {
      const lease = await allocateIosFakeProviderLease(daemon);
      const flags = iosLeaseFlags(lease.leaseId);
      const options = { meta: iosLeaseMeta(lease.leaseId) };
      assertRpcOk(await daemon.callCommand('open', ['com.example.demo'], flags, options));
      const before = runtime.calls.length;
      const error = assertRpcError(
        await daemon.callCommand(
          'open',
          ['com.example.demo'],
          { ...flags, relaunch: true, launchConsole: '/tmp/app.log' },
          options,
        ),
        500,
        'UNSUPPORTED_OPERATION',
        /local or Limrun iOS simulator/,
      );
      assert.equal(
        (error.details as Record<string, unknown>).reason,
        'launch-console-owner-unadmitted',
      );
      assert.deepEqual(
        runtime.calls.slice(before).filter((call) => call.type === 'open' || call.type === 'close'),
        [],
      );
    },
  );
});

test('provider lease allocation names the missing plugin before issuing a lease', async () => {
  const daemon = await createProviderScenarioHarness({
    providerRuntimeIds: [FAKE_PROVIDER],
    deviceInventoryProvider: async () => null,
  });
  // A daemon never reuses an id it issued, so naming the refused lease's id again proves no lease
  // was recorded.
  const leaseId = 'abcdef0123456789abcdef0123456789';
  try {
    const response = await daemon.callCommand(
      'lease_allocate',
      [],
      { platform: 'ios', tenant: 'team-a', runId: 'run-a', leaseProvider: 'testmu' },
      {
        meta: {
          tenantId: 'team-a',
          runId: 'run-a',
          leaseId,
          leaseBackend: 'ios-instance',
          leaseProvider: 'testmu',
        },
      },
    );
    const error = assertRpcError(response, 500, 'UNSUPPORTED_OPERATION', /@agent-device\/testmu/);
    const details = error.details as Record<string, unknown>;
    assert.equal(details.reason, 'provider-not-registered');
    assert.equal(details.provider, 'testmu');
    assert.deepEqual(details.registeredProviders, [FAKE_PROVIDER]);
    assert.equal(details.package, '@agent-device/testmu');
    assert.equal(
      details.installCommand,
      'agent-device plugins add @agent-device/testmu@nightly-0.22',
    );
    assert.match(String(error.hint), /daemon stop/);
    const retried = await daemon.callCommand(
      'lease_allocate',
      [],
      { tenant: 'team-a', runId: 'run-a' },
      { meta: { tenantId: 'team-a', runId: 'run-a', leaseId } },
    );
    assert.equal(assertRpcOk<{ lease: DeviceLease }>(retried).lease.leaseId, leaseId);
  } finally {
    await daemon.close();
  }
});

test('proxy lease allocation remains daemon-local when direct runtimes are configured', async () => {
  const daemon = await createProviderScenarioHarness({
    providerRuntimeIds: [FAKE_PROVIDER],
    deviceInventoryProvider: async () => null,
  });
  try {
    const response = await daemon.callCommand(
      'lease_allocate',
      [],
      { tenant: 'team-a', runId: 'run-a', leaseProvider: 'proxy' },
      {
        meta: {
          tenantId: 'team-a',
          runId: 'run-a',
          leaseProvider: 'proxy',
        },
      },
    );
    assert.equal(assertRpcOk<{ lease: DeviceLease }>(response).lease.leaseProvider, 'proxy');
  } finally {
    await daemon.close();
  }
});

async function runFakeProviderScenario(
  daemon: Awaited<ReturnType<typeof createProviderScenarioHarness>>,
  runtime: FakeProviderDeviceRuntime,
): Promise<void> {
  await withProviderScenarioTempDir('agent-device-provider-runtime-', async (tempDir) => {
    const appPath = path.join(tempDir, 'demo.apk');
    fs.writeFileSync(appPath, 'fake apk');
    const lease = await allocateFakeProviderLease(daemon);
    await runProviderScenario(daemon, providerScenarioSteps(appPath, lease, runtime), {
      flags: leaseFlags(lease.leaseId),
      meta: leaseMeta(lease.leaseId),
    });
    assertFakeProviderScenarioResult(runtime, lease, appPath);
  });
}

async function allocateFakeProviderLease(
  daemon: Awaited<ReturnType<typeof createProviderScenarioHarness>>,
): Promise<DeviceLease> {
  const allocate = await daemon.callCommand('lease_allocate', [], leaseFlags(), {
    meta: leaseMeta(),
  });
  return assertRpcOk<{ lease: DeviceLease }>(allocate).lease;
}

async function allocateIosFakeProviderLease(
  daemon: Awaited<ReturnType<typeof createProviderScenarioHarness>>,
): Promise<DeviceLease> {
  const allocate = await daemon.callCommand('lease_allocate', [], iosLeaseFlags(), {
    meta: iosLeaseMeta(),
  });
  return assertRpcOk<{ lease: DeviceLease }>(allocate).lease;
}

function providerScenarioSteps(
  appPath: string,
  lease: DeviceLease,
  runtime: FakeProviderDeviceRuntime,
): ProviderScenarioStep[] {
  const portReverse = expectedPortReverseData(lease.leaseId);
  return [
    {
      name: 'heartbeat',
      command: 'lease_heartbeat',
      expectData: { provider: { provider: FAKE_PROVIDER } },
    },
    {
      name: 'port-reverse',
      command: 'runtime',
      positionals: ['port-reverse'],
      flags: DEVTOOLS_PORT_REVERSE,
      expectData: { action: 'port-reverse', ...portReverse },
    },
    {
      name: 'install',
      command: 'install',
      positionals: [appPath],
      expectData: { platform: 'android', packageName: 'com.example.installed' },
    },
    {
      name: 'open',
      command: 'open',
      positionals: ['com.example.demo'],
      expectData: {
        platform: 'android',
        id: runtime.deviceIdForLease(lease.leaseId),
        serial: runtime.deviceIdForLease(lease.leaseId),
      },
    },
    { name: 'click', command: 'click', positionals: ['10', '20'], expectData: { x: 10, y: 20 } },
    { name: 'snapshot', command: 'snapshot' },
    {
      name: 'diff',
      command: 'diff',
      positionals: ['snapshot'],
      expectData: {
        baselineInitialized: false,
        summary: { additions: 0, removals: 0, unchanged: 1 },
      },
    },
    {
      name: 'release',
      command: 'lease_release',
      expectData: { released: true, provider: { provider: FAKE_PROVIDER } },
    },
  ];
}

function expectedPortReverseData(leaseId: string): Record<string, unknown> {
  return {
    provider: FAKE_PROVIDER,
    leaseId,
    devicePort: DEVTOOLS_PORT_REVERSE.devicePort,
    hostPort: DEVTOOLS_PORT_REVERSE.hostPort,
    name: DEVTOOLS_PORT_REVERSE.portReverseName,
  };
}

function assertFakeProviderScenarioResult(
  runtime: FakeProviderDeviceRuntime,
  lease: DeviceLease,
  appPath: string,
): void {
  const deviceId = runtime.deviceIdForLease(lease.leaseId);
  assert.deepEqual(
    runtime.calls.find((call) => call.type === 'install'),
    {
      type: 'install',
      deviceId,
      app: '',
      appPath,
    },
  );
  assert.deepEqual(
    runtime.calls.find((call) => call.type === 'open'),
    {
      type: 'open',
      deviceId,
      app: 'com.example.demo',
      url: undefined,
    },
  );
  assert.deepEqual(
    runtime.calls.find((call) => call.type === 'tap'),
    {
      type: 'tap',
      deviceId,
      x: 10,
      y: 20,
    },
  );
  assertFakeProviderCallOrder(runtime.calls);
}

function assertFakeProviderCallOrder(calls: FakeProviderCall[]): void {
  assert.deepEqual(
    calls.map((call) => call.type),
    [
      'lease.allocate',
      'lease.heartbeat',
      'inventory',
      'portReverse.ensure',
      'inventory',
      'install',
      'inventory',
      'open',
      'tap',
      'snapshot',
      'snapshot',
      'lease.release',
    ],
  );
}
