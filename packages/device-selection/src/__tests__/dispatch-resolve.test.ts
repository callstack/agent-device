import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  flushDiagnosticsToSessionFile,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';

const mockFindIosSimulatorInstalledApp = vi.fn();
const mockListAppleDevices = vi.fn();
import {
  resolveTargetDevice as resolveTargetDeviceInContext,
  resolveTargetDeviceSelection as resolveTargetDeviceSelectionInContext,
  withResolveTargetDeviceCacheScope,
} from '../dispatch-resolve.ts';
import {
  withTestDeviceInventory,
  withTestDeviceInventoryProvider as withDeviceInventoryProvider,
} from '../inventory-gateways.fixtures.ts';
import {
  hostAppDevice,
  webSessionDevice,
  type DeviceInfo,
  type WebSessionIdentity,
} from '@agent-device/kernel/device';
import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';

const physical: DeviceInfo = {
  platform: 'apple',
  id: 'phys-1',
  name: 'My iPhone',
  kind: 'device',
  target: 'mobile',
  booted: true,
};

const simulator: DeviceInfo = {
  platform: 'apple',
  id: 'sim-1',
  name: 'iPhone 16',
  kind: 'simulator',
  target: 'mobile',
  booted: false,
};

const bootedSimulator: DeviceInfo = {
  platform: 'apple',
  id: 'sim-2',
  name: 'iPhone 15',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const secondBootedSimulator: DeviceInfo = {
  platform: 'apple',
  id: 'sim-3',
  name: 'iPhone 16',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const webDesktop: DeviceInfo = {
  platform: 'web',
  id: 'agent-browser-chrome',
  name: 'Agent Browser Chrome',
  kind: 'device',
  target: 'desktop',
  booted: true,
};

const androidEmulator: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel 9 Pro XL',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};

const macDesktop: DeviceInfo = {
  platform: 'apple',
  id: 'host-macos-local',
  name: 'Test Mac',
  kind: 'device',
  target: 'desktop',
  appleOs: 'macos',
  booted: true,
};

async function resolveTargetDevice(
  ...args: Parameters<typeof resolveTargetDeviceInContext>
): ReturnType<typeof resolveTargetDeviceInContext> {
  return await withTestDeviceInventory(
    {
      local: async (request) =>
        request.platform === 'macos' ||
        (request.platform === 'apple' && request.target === 'desktop')
          ? [macDesktop]
          : await mockListAppleDevices(request),
      findInstalledApp: mockFindIosSimulatorInstalledApp,
    },
    async () => await resolveTargetDeviceInContext(...args),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  mockFindIosSimulatorInstalledApp.mockReset();
  mockFindIosSimulatorInstalledApp.mockResolvedValue(undefined);
  mockListAppleDevices.mockReset();
});

test('an app target selects the app device in either order of one request', async () => {
  const resolveAppDevice = vi.fn(async (host: DeviceInfo, appTarget: string) =>
    hostAppDevice(host, appTarget),
  );
  // Each entry is one resolution of the same request, with or without an app target.
  const resolveInOrder = async (targets: Array<string | undefined>): Promise<DeviceInfo[]> =>
    await withTestDeviceInventory(
      { local: async () => [macDesktop], resolveAppDevice },
      async () =>
        await withResolveTargetDeviceCacheScope(async () => {
          const devices: DeviceInfo[] = [];
          for (const appDeviceTarget of targets) {
            devices.push(
              await resolveTargetDeviceInContext(
                { platform: 'macos' },
                appDeviceTarget ? { env: {}, appDeviceTarget } : { env: {} },
              ),
            );
          }
          return devices;
        }),
    );
  const app = 'host-macos-local:app:com.example.one';

  // The request keeps the host; each resolution that names an app gets that app's device.
  const appFirst = await resolveInOrder(['com.example.one', undefined]);
  assert.deepEqual(
    appFirst.map((device) => device.id),
    [app, macDesktop.id],
  );
  assert.deepEqual(appFirst[0]?.hostApp, {
    hostDeviceId: macDesktop.id,
    bundleId: 'com.example.one',
  });

  // A batch or replay that locked the host first still opens each app device it names.
  const batch = await resolveInOrder([undefined, 'com.example.one', undefined, 'com.example.two']);
  assert.deepEqual(
    batch.map((device) => device.id),
    [macDesktop.id, app, macDesktop.id, 'host-macos-local:app:com.example.two'],
  );

  assert.deepEqual(
    (await resolveInOrder([undefined])).map((device) => device.id),
    [macDesktop.id],
  );
});

test('a web request names the device of its session, and a request without one keeps the host', async () => {
  const webHost: DeviceInfo = {
    platform: 'web',
    id: 'agent-browser-chrome',
    name: 'Agent Browser Chrome',
    kind: 'device',
    target: 'desktop',
    booted: true,
  };
  const resolveWeb = async (webSession: WebSessionIdentity | undefined): Promise<DeviceInfo> =>
    await withTestDeviceInventory(
      { local: async () => [webHost] },
      async () =>
        await resolveTargetDeviceInContext(
          { platform: 'web' },
          webSession ? { env: {}, webSession } : { env: {} },
        ),
    );

  assert.deepEqual(await resolveWeb({ name: 'one' }), webSessionDevice(webHost, { name: 'one' }));
  assert.notEqual((await resolveWeb({ name: 'two' })).id, (await resolveWeb({ name: 'one' })).id);
  assert.equal((await resolveWeb(undefined)).id, webHost.id);
  await assert.rejects(
    resolveWeb({ name: 'one ' }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'web_session_name_invalid',
  );
  assert.notEqual(
    (await resolveWeb({ name: 'one', namespace: { kind: 'tenant', id: 'tenant-1' } })).id,
    (await resolveWeb({ name: 'one', namespace: { kind: 'tenant', id: 'tenant-2' } })).id,
  );
  await assert.rejects(
    resolveWeb({ name: 'one:app:two' }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.details?.reason === 'web_session_name_invalid',
  );
});

test('a web session leaves a device other than the local web host as selected', async () => {
  const resolved = await withDeviceInventoryProvider(
    async () => [androidEmulator],
    async () =>
      await resolveTargetDeviceInContext(
        { platform: 'android' },
        { env: {}, webSession: { name: 'one' } },
      ),
  );

  assert.equal(resolved.id, androidEmulator.id);
});

test('resolveTargetDevice narrows local Android discovery to an explicit serial', async () => {
  let requestedInventory: DeviceInventoryRequest | undefined;

  const result = await withDeviceInventoryProvider(
    async (request) => {
      requestedInventory = request;
      return [androidEmulator];
    },
    async () =>
      await resolveTargetDeviceInContext(
        {
          platform: 'android',
          serial: androidEmulator.id,
        },
        { env: process.env },
      ),
  );

  assert.equal(result.id, androidEmulator.id);
  assert.equal(requestedInventory!.serial, androidEmulator.id);
  assert.equal(requestedInventory!.androidSerialAllowlist, undefined);
});

test.each([
  { platform: 'android' },
  { platform: 'android', device: 'demo' },
  { platform: 'android', serial: 'apksim:demo' },
  {},
] as const)('device selection with %j never asks for app simulators', async (flags) => {
  const requests: DeviceInventoryRequest[] = [];
  await expectDeviceNotFound(() =>
    withTestDeviceInventory(
      {
        local: async (request) => {
          requests.push(request);
          return [];
        },
      },
      async () =>
        await resolveTargetDeviceInContext(flags, {
          env: process.env,
          androidAvdSelection: 'include-stopped',
          coldPick: { command: 'boot', pick: 'newest' },
        }),
    ),
  );
  assert.ok(requests.length > 0);
  for (const request of requests) assert.equal('includeAppSimulators' in request, false);
});

test('resolveTargetDevice does not discover an explicit Android serial outside its allowlist', async () => {
  let requestedInventory: DeviceInventoryRequest | undefined;

  await expectDeviceNotFound(() =>
    withDeviceInventoryProvider(
      async (request) => {
        requestedInventory = request;
        return [];
      },
      async () =>
        await resolveTargetDeviceInContext(
          {
            platform: 'android',
            serial: androidEmulator.id,
            androidDeviceAllowlist: 'emulator-5556',
          },
          { env: process.env },
        ),
    ),
  );

  assert.deepEqual(requestedInventory!.androidSerialAllowlist, ['emulator-5556']);
});

test('resolveTargetDevice reuses request-scoped device resolution cache for identical selectors', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator]);

  const [first, second] = await withResolveTargetDeviceCacheScope(async () => [
    await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env }),
    await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env }),
  ]);

  assert.equal(first.id, 'sim-2');
  assert.equal(second.id, 'sim-2');
  assert.equal(mockListAppleDevices.mock.calls.length, 1);
});

test('resolveTargetDevice reuses the request cache after the inventory configures the host env', async () => {
  const env: Record<string, string | undefined> = { PATH: '/usr/bin' };
  mockListAppleDevices.mockImplementation(async () => {
    env.ANDROID_HOME = '/sdk';
    env.PATH = `/sdk/platform-tools:${env.PATH}`;
    return [bootedSimulator];
  });

  await withResolveTargetDeviceCacheScope(async () => {
    const first = await resolveTargetDevice({ udid: 'sim-2' }, { env });
    const inventoryReads = mockListAppleDevices.mock.calls.length;
    const second = await resolveTargetDevice({ udid: 'sim-2' }, { env });

    assert.equal(first.id, 'sim-2');
    assert.equal(second.id, 'sim-2');
    assert.equal(mockListAppleDevices.mock.calls.length, inventoryReads);
  });
});

test('resolveTargetDevice request cache key separates env-derived device allowlists', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator]);

  await withResolveTargetDeviceCacheScope(async () => {
    await resolveTargetDevice({ udid: 'sim-2' }, { env: {} });
    const inventoryReads = mockListAppleDevices.mock.calls.length;
    await resolveTargetDevice(
      { udid: 'sim-2' },
      { env: { AGENT_DEVICE_ANDROID_DEVICE_ALLOWLIST: 'emulator-5554' } },
    );

    assert.equal(mockListAppleDevices.mock.calls.length, inventoryReads * 2);
  });
});

test('resolveTargetDevice request cache key separates device selectors', async () => {
  mockListAppleDevices.mockResolvedValue([simulator, bootedSimulator]);

  await withResolveTargetDeviceCacheScope(async () => {
    await resolveTargetDevice({ platform: 'ios', device: 'iPhone 16' }, { env: process.env });
    await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env });
  });

  assert.equal(mockListAppleDevices.mock.calls.length, 2);
});

test('resolveTargetDevice selects the unique booted simulator with the requested app', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator, secondBootedSimulator]);
  mockFindIosSimulatorInstalledApp.mockImplementation(async (device) =>
    device.id === secondBootedSimulator.id ? 'com.example.demo' : undefined,
  );

  const result = await resolveTargetDevice(
    { platform: 'ios' },
    { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
  );

  assert.equal(result.id, secondBootedSimulator.id);
  assert.deepEqual(
    mockFindIosSimulatorInstalledApp.mock.calls.map(([device, app]) => [device.id, app]),
    [
      [bootedSimulator.id, 'com.example.demo'],
      [secondBootedSimulator.id, 'com.example.demo'],
    ],
  );
});

test('app-narrowed selection reports its own typed provenance, not a generic local reason', async () => {
  // Two booted simulators, the app installed on exactly one: the resolver owns
  // the narrowing, so the metadata must say so instead of `preferred-local`
  // computed against the unnarrowed inventory.
  mockListAppleDevices.mockResolvedValue([bootedSimulator, secondBootedSimulator]);
  mockFindIosSimulatorInstalledApp.mockImplementation(async (device) =>
    device.id === secondBootedSimulator.id ? 'com.example.demo' : undefined,
  );

  const selection = await withTestDeviceInventory(
    {
      local: async (request) => await mockListAppleDevices(request),
      findInstalledApp: mockFindIosSimulatorInstalledApp,
    },
    async () =>
      await resolveTargetDeviceSelectionInContext(
        { platform: 'ios' },
        { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
      ),
  );

  assert.equal(selection.device.id, secondBootedSimulator.id);
  assert.equal(selection.reason, 'single-app-installed-local');
  assert.equal(selection.source, 'local');
  assert.equal(selection.candidateCount, 1);
});

test('resolveTargetDevice leaves platform-less static app selection to normal cross-platform resolution', async () => {
  // One booted device: cross-platform resolution answers without probing simulators for the app.
  const result = await withDeviceInventoryProvider(
    async (request) => {
      assert.equal(request.platform, undefined);
      return [androidEmulator];
    },
    async () =>
      await resolveTargetDeviceInContext(
        {},
        { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
      ),
  );

  assert.equal(result.id, androidEmulator.id);
  assert.equal(mockFindIosSimulatorInstalledApp.mock.calls.length, 0);
});

test('platform-less resolution refuses to pick between equally booted devices', async () => {
  // Three booted devices and no identity: the previous winner was simply the first in discovery
  // order, so a caller could get a successful answer about a device they never selected.
  const error = await withDeviceInventoryProvider(
    async () => [androidEmulator, bootedSimulator, secondBootedSimulator],
    async () => {
      try {
        await resolveTargetDeviceInContext(
          {},
          { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
        );
      } catch (error) {
        return error;
      }
      throw new assert.AssertionError({
        message: 'expected ambiguous device resolution to refuse',
      });
    },
  );

  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'AMBIGUOUS_MATCH');
  const listed = (error.details?.devices ?? []) as Array<{ id: string }>;
  assert.deepEqual(
    listed.map((device) => device.id),
    [androidEmulator.id, bootedSimulator.id, secondBootedSimulator.id],
  );
  assert.match(String(error.details?.hint ?? ''), /--serial emulator-5554|--device/);
  assert.equal(mockFindIosSimulatorInstalledApp.mock.calls.length, 0);
});

test('resolveTargetDevice reuses an app-aware iOS selection for later iOS resolution', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator, secondBootedSimulator]);
  mockFindIosSimulatorInstalledApp.mockImplementation(async (device) =>
    device.id === secondBootedSimulator.id ? 'com.example.demo' : undefined,
  );

  const [appAware, laterResolution] = await withResolveTargetDeviceCacheScope(async () => [
    await resolveTargetDevice(
      { platform: 'ios' },
      { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
    ),
    await resolveTargetDevice({ platform: 'ios' }, { env: process.env }),
  ]);

  assert.equal(appAware.id, secondBootedSimulator.id);
  assert.equal(laterResolution.id, secondBootedSimulator.id);
  assert.equal(mockListAppleDevices.mock.calls.length, 1);
});

test('resolveTargetDevice refuses booted simulator selection when the requested app is absent', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator, secondBootedSimulator]);

  const error = await resolveTargetDevice(
    { platform: 'ios' },
    { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
  ).catch((error) => error);

  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'APP_NOT_INSTALLED');
  assert.match(error.message, /No booted iOS simulator has com\.example\.demo installed/);
  // Keyed `devices`, not `candidates`: the find handler's element matches own
  // that key with an incompatible shape (@agent-device/kernel/errors).
  assert.equal(error.details?.candidates, undefined);
  assert.deepEqual(error.details?.devices, [
    { id: bootedSimulator.id, name: bootedSimulator.name, booted: true },
    { id: secondBootedSimulator.id, name: secondBootedSimulator.name, booted: true },
  ]);
});

test('resolveTargetDevice refuses ambiguous booted simulator app matches', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator, secondBootedSimulator]);
  mockFindIosSimulatorInstalledApp.mockResolvedValue('com.example.demo');

  const error = await resolveTargetDevice(
    { platform: 'ios' },
    { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
  ).catch((error) => error);

  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'AMBIGUOUS_MATCH');
  assert.match(error.message, /Multiple booted iOS simulators have com\.example\.demo installed/);
  assert.equal(error.details?.hint, 'Pass --udid to select the intended simulator explicitly.');
  assert.equal(error.details?.dispatched, 'no');
  assert.deepEqual(error.details?.devices, [
    { id: bootedSimulator.id, name: bootedSimulator.name, booted: true },
    { id: secondBootedSimulator.id, name: secondBootedSimulator.name, booted: true },
  ]);
});

test('resolveTargetDevice preserves an explicit device selector when platform is omitted', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator, secondBootedSimulator]);

  const result = await resolveTargetDevice(
    { udid: bootedSimulator.id },
    { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
  );

  assert.equal(result.id, bootedSimulator.id);
  assert.equal(mockFindIosSimulatorInstalledApp.mock.calls.length, 0);
});

test('resolveTargetDevice does not reuse cache across request scopes', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator]);

  await withResolveTargetDeviceCacheScope(
    async () =>
      await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env }),
  );
  await withResolveTargetDeviceCacheScope(
    async () =>
      await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env }),
  );

  assert.equal(mockListAppleDevices.mock.calls.length, 2);
});

test('resolveTargetDevice reuses cache across nested request scopes', async () => {
  mockListAppleDevices.mockResolvedValue([bootedSimulator]);

  await withResolveTargetDeviceCacheScope(async () => {
    await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env });
    await withResolveTargetDeviceCacheScope(
      async () =>
        await resolveTargetDevice({ platform: 'ios', device: 'iPhone 15' }, { env: process.env }),
    );
  });

  assert.equal(mockListAppleDevices.mock.calls.length, 1);
});

test('resolveTargetDevice uses injected device inventory without local discovery', async () => {
  const result = await withDeviceInventoryProvider(
    async (request) => {
      assert.equal(request.platform, 'ios');
      assert.equal(request.deviceName, 'Remote iPhone');
      return [{ ...bootedSimulator, id: 'remote-ios-1', name: 'Remote iPhone' }];
    },
    async () =>
      await resolveTargetDeviceInContext(
        { platform: 'ios', device: 'Remote iPhone' },
        { env: process.env },
      ),
  );

  assert.equal(result.id, 'remote-ios-1');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice preserves physical-device backend evidence from injected inventory', async () => {
  const result = await withDeviceInventoryProvider(
    async () => [{ ...physical, iosPhysicalDeviceBackend: 'xctest' }],
    async () =>
      await resolveTargetDeviceInContext(
        { platform: 'ios', udid: physical.id },
        { env: process.env },
      ),
  );

  assert.equal(result.iosPhysicalDeviceBackend, 'xctest');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDeviceSelection reports one candidate for an explicit Apple identity', async () => {
  const selection = await withDeviceInventoryProvider(
    async () => [physical, bootedSimulator],
    async () =>
      await resolveTargetDeviceSelectionInContext(
        { platform: 'ios', udid: physical.id },
        { env: process.env },
      ),
  );

  assert.equal(selection.device.id, physical.id);
  assert.equal(selection.reason, 'explicit-selector');
  assert.equal(selection.candidateCount, 1);
});

test('platform-only local selection reports inferred precedence instead of explicit identity', async () => {
  const selection = await withTestDeviceInventory(
    {
      local: async () => [bootedSimulator, simulator],
    },
    async () =>
      await resolveTargetDeviceSelectionInContext({ platform: 'ios' }, { env: process.env }),
  );

  assert.equal(selection.device.id, bootedSimulator.id);
  assert.equal(selection.reason, 'single-booted-local');
  assert.equal(selection.source, 'local');
});

test.each([
  ['ios', simulator, { ...simulator, id: 'sim-4', name: 'iPhone 17' }],
  [
    'android',
    { ...androidEmulator, id: 'Pixel_9', name: 'Pixel 9', booted: false },
    { ...androidEmulator, id: 'Pixel_10', name: 'Pixel 10', booted: false },
  ],
] as const)(
  'boot --pick reaches %s inventory selection and nothing else picks',
  async (platform, first, second) => {
    const resolve = async (pick?: 'newest') =>
      await withTestDeviceInventory(
        { local: async () => [physical, first, second] },
        async () =>
          await resolveTargetDeviceSelectionInContext(
            { platform },
            {
              env: process.env,
              androidAvdSelection: 'include-stopped',
              coldPick: { command: 'boot', pick },
            },
          ),
      );

    await assert.rejects(resolve(), (error: unknown) => {
      return error instanceof AppError && error.code === 'AMBIGUOUS_MATCH';
    });
    const selection = await resolve('newest');
    assert.equal(selection.device.id, first.id);
    assert.equal(selection.reason, 'newest-bootable-local');
  },
);

test('platform-only provider selection reports provider inference', async () => {
  const selection = await withTestDeviceInventory(
    {
      provider: {
        discover: async () => ({ kind: 'inventory', devices: [physical] }),
      },
      local: async () => {
        throw new Error('provider inventory should not fall back to local discovery');
      },
    },
    async () =>
      await resolveTargetDeviceSelectionInContext({ platform: 'ios' }, { env: process.env }),
  );

  assert.equal(selection.device.id, physical.id);
  assert.equal(selection.reason, 'single-provider-device');
  assert.equal(selection.source, 'provider');
});

test('resolveTargetDevice preserves Apple simulator preference with injected inventory', async () => {
  const result = await withTestDeviceInventory(
    {
      provider: {
        discover: async () => ({ kind: 'declined' }),
      },
      local: async () => [simulator],
    },
    async () => await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env }),
  );

  assert.equal(result.id, 'sim-1');
  assert.equal(result.kind, 'simulator');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice keeps provider Apple inventory isolated from local fallback', async () => {
  const localDiscover = vi.fn(async () => [simulator]);

  const result = await withTestDeviceInventory(
    {
      provider: {
        discover: async (request) => {
          assert.equal(request.platform, 'ios');
          return { kind: 'inventory', devices: [physical] };
        },
      },
      local: localDiscover,
    },
    async () => await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env }),
  );

  assert.equal(result.id, physical.id);
  assert.equal(localDiscover.mock.calls.length, 0);
});

test('resolveTargetDevice propagates cancellation from the local Apple simulator probe', async () => {
  const canceled = new AppError('COMMAND_FAILED', 'request canceled', {
    reason: 'request_canceled',
  });
  let localCalls = 0;

  await assert.rejects(
    withTestDeviceInventory(
      {
        local: async () => {
          if (localCalls++ === 0) return [physical];
          throw canceled;
        },
      },
      async () => await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env }),
    ),
    (error) => error === canceled,
  );
});

test('resolveTargetDevice propagates missing inventory wiring from the local Apple simulator probe', async () => {
  const unavailable = new AppError(
    'COMMAND_FAILED',
    'Device inventory gateway is unavailable outside request execution',
    { reason: 'device_inventory_context_unavailable' },
  );
  let localCalls = 0;

  await assert.rejects(
    withTestDeviceInventory(
      {
        local: async () => {
          if (localCalls++ === 0) return [physical];
          throw unavailable;
        },
      },
      async () => await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env }),
    ),
    (error) => error === unavailable,
  );
});

test('resolveTargetDevice keeps genuine local Apple simulator probe failures best-effort', async () => {
  let localCalls = 0;
  const result = await withTestDeviceInventory(
    {
      local: async () => {
        if (localCalls++ === 0) return [physical];
        throw new Error('simctl timed out');
      },
    },
    async () => await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env }),
  );

  assert.equal(result.id, physical.id);
});

test('resolveTargetDevice treats empty injected inventory as authoritative', async () => {
  await expectDeviceNotFound(() =>
    withDeviceInventoryProvider(
      async () => [],
      async () => await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env }),
    ),
  );

  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice resolves web through generic inventory without Apple fallback', async () => {
  const result = await withDeviceInventoryProvider(
    async (request) => {
      assert.equal(request.platform, 'web');
      assert.equal(request.deviceName, 'Agent Browser Chrome');
      return [webDesktop];
    },
    async () =>
      await resolveTargetDeviceInContext(
        {
          platform: 'web',
          device: 'Agent Browser Chrome',
        },
        { env: process.env },
      ),
  );

  assert.equal(result.platform, 'web');
  assert.equal(result.id, 'agent-browser-chrome');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice fast-paths explicit macOS without Apple mobile discovery', async () => {
  const result = await resolveTargetDevice({ platform: 'macos' }, { env: process.env });

  assert.equal(result.platform, 'apple');
  assert.equal(result.appleOs, 'macos');
  assert.equal(result.id, 'host-macos-local');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice fast-paths Apple desktop target without simulator-set discovery', async () => {
  const result = await resolveTargetDevice(
    {
      platform: 'apple',
      target: 'desktop',
      iosSimulatorDeviceSet: '/tmp/simulators',
    },
    { env: process.env },
  );

  assert.equal(result.platform, 'apple');
  assert.equal(result.appleOs, 'macos');
  assert.equal(result.target, 'desktop');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice fast-path preserves macOS selector validation', async () => {
  await expectDeviceNotFound(() =>
    resolveTargetDevice({ platform: 'macos', udid: 'other-mac' }, { env: process.env }),
  );

  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice keeps simulator-set scope separate from the macOS host target', async () => {
  const requests: DeviceInventoryRequest[] = [];
  await withTestDeviceInventory(
    {
      local: async (request) => {
        requests.push(request);
        return request.platform === 'macos' ? [macDesktop] : [simulator];
      },
    },
    async () => {
      const simulatorResult = await resolveTargetDeviceInContext(
        {
          platform: 'ios',
          iosSimulatorDeviceSet: '/tmp/isolated-set',
        },
        { env: process.env },
      );
      const macResult = await resolveTargetDeviceInContext(
        {
          platform: 'macos',
          iosSimulatorDeviceSet: '/tmp/isolated-set',
        },
        { env: process.env },
      );
      assert.equal(simulatorResult.id, simulator.id);
      assert.equal(macResult.id, macDesktop.id);
    },
  );

  assert.equal(requests[0]?.iosSimulatorSetPath, '/tmp/isolated-set');
  assert.equal(requests[1]?.iosSimulatorSetPath, undefined);
});

test('the resolve_target_device phase shows the requested udid and simulator set', async () => {
  // Recovery lanes answer FROM the request log: a manifest-first stop must be provable from the
  // phase line alone, so the requested identity and the set it was scoped to are echoed there.
  const logDir = mkdtempForTestSync('dispatch-resolve-diag-');
  const logPath = `${logDir}/requests.ndjson`;
  await withTestDeviceInventory(
    {
      local: async () => [simulator],
      findInstalledApp: mockFindIosSimulatorInstalledApp,
    },
    async () => {
      await withDiagnosticsScope(
        { session: 'qa', command: 'record', debug: true, logPath },
        async () => {
          await resolveTargetDeviceInContext(
            {
              platform: 'apple',
              udid: simulator.id,
              iosSimulatorDeviceSet: '/tmp/recovery-set',
            },
            { env: process.env },
          );
          flushDiagnosticsToSessionFile({ force: true });
        },
      );
    },
  );

  const phases = fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { phase: string; data?: Record<string, unknown> })
    .filter((entry) => entry.phase === 'resolve_target_device');
  assert.equal(phases.length, 1);
  assert.equal(phases[0]?.data?.udid, simulator.id);
  assert.equal(phases[0]?.data?.iosSimulatorSetPath, '/tmp/recovery-set');
});

test('resolveTargetDevice discovers simulators in the daemon operator set when the request names none', async () => {
  vi.stubEnv('AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET', '/tmp/operator-set');
  const requests: DeviceInventoryRequest[] = [];
  await withTestDeviceInventory(
    {
      local: async (request) => {
        requests.push(request);
        return [simulator];
      },
    },
    async () => {
      const result = await resolveTargetDeviceInContext({ platform: 'ios' }, { env: process.env });
      assert.equal(result.id, simulator.id);
    },
  );

  assert.equal(requests[0]?.iosSimulatorSetPath, '/tmp/operator-set');
});

test('resolveTargetDevice refuses a request naming another set than the daemon operator set before discovery', async () => {
  vi.stubEnv('AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET', '/tmp/operator-set');

  const err = await resolveTargetDevice(
    {
      platform: 'ios',
      iosSimulatorDeviceSet: '/tmp/other-set',
    },
    { env: process.env },
  ).catch((error) => error);

  assert.ok(err instanceof AppError);
  assert.equal(err.code, 'INVALID_ARGS');
  assert.equal(err.details?.reason, 'ios_simulator_device_set_outside_daemon_set');
  assert.equal(mockListAppleDevices.mock.calls.length, 0);
});

test('resolveTargetDevice serves macOS and Android requests naming another set on a daemon scoped to an operator set', async () => {
  vi.stubEnv('AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET', '/tmp/operator-set');
  const requests: DeviceInventoryRequest[] = [];
  await withTestDeviceInventory(
    {
      local: async (request) => {
        requests.push(request);
        return request.platform === 'macos' ? [macDesktop] : [androidEmulator];
      },
    },
    async () => {
      const macResult = await resolveTargetDeviceInContext(
        {
          platform: 'macos',
          iosSimulatorDeviceSet: '/tmp/other-set',
        },
        { env: process.env },
      );
      const androidResult = await resolveTargetDeviceInContext(
        {
          platform: 'android',
          iosSimulatorDeviceSet: '/tmp/other-set',
        },
        { env: process.env },
      );
      assert.equal(macResult.id, macDesktop.id);
      assert.equal(androidResult.id, androidEmulator.id);
    },
  );

  assert.equal(requests[0]?.iosSimulatorSetPath, undefined);
});

async function expectDeviceNotFound(action: () => Promise<unknown>): Promise<void> {
  const err = await action().catch((error) => error);

  assert.ok(err instanceof AppError);
  assert.equal(err.code, 'DEVICE_NOT_FOUND');
}
