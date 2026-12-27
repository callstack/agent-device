import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import {
  type DeviceInventorySource,
  type InventoryPlatformModule,
  createPlatformModuleRegistry,
} from '@agent-device/contracts/platform-module';
import { missingOptionalPlatformError } from '@agent-device/contracts/plugin-installation';
import {
  testInventoryHost,
  testRequestScope,
} from '@agent-device/device-selection/inventory-gateways-fixtures';
import { resolveTargetDeviceSelection } from '@agent-device/device-selection/dispatch-resolve';
import { withDeviceInventoryContext } from '@agent-device/device-selection/device-inventory-context';
import { PLATFORMS, type DeviceInfo } from '@agent-device/kernel/device';
import type {
  HostCommandRequest,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import { createAndroidInventoryModule } from '@agent-device/platform-android';
import { mkdtempForTest } from '@agent-device/test-kit';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { attachAppleSelectionProbes } from './platform-runtime-device-inventory.ts';

// A core version no release channel pins, so an absent family's install hint names the bare package.
import { macOsPlatformCompositionFixture } from './platform-runtime-macos-leaf.fixtures.ts';

const CORE_VERSION = '0.0.0-test';

// macOS desktop automation is the managed macOS package's: composing it binds the leaf to the
// bundled Apple owner, as the daemon's composition does.
macOsPlatformCompositionFixture();

const simctl = vi.hoisted(() => ({
  listapps: [] as Array<{ deviceId: string; apps: Record<string, unknown> }>,
  calls: [] as string[],
}));

function simulator(id: string): DeviceInfo {
  return {
    platform: 'apple',
    id,
    name: id,
    kind: 'simulator',
    appleOs: 'ios',
    target: 'mobile',
    booted: true,
  };
}

function source(devices: readonly DeviceInfo[]): DeviceInventorySource {
  return { discover: async () => devices };
}

describe('production device inventory composition', () => {
  test('narrows app-based simulator selection through the factory-installed probe', async () => {
    // Guards the production wiring: the package-level composer only knows the injected
    // probe, so only this path proves the root factory attaches the Apple one to the
    // request context.
    simctl.listapps = [
      {
        deviceId: 'sim-b',
        apps: { 'com.example.demo': { Bundle: 'com.example.demo', CFBundleName: 'Demo' } },
      },
    ];
    const modules: InventoryPlatformModule[] = PLATFORMS.map((family) => ({
      family,
      loadInventory: async () =>
        source(family === 'apple' ? [simulator('sim-a'), simulator('sim-b')] : []),
    }));
    const gateways = await attachAppleSelectionProbes({
      registry: createPlatformModuleRegistry(modules, (family) =>
        missingOptionalPlatformError(family, CORE_VERSION),
      ),
      loadHost: async () => testInventoryHost,
      env: {},
    });

    // The fake answers through the production tool-provider scope — the same seam the
    // package's own tests install with — so no module mock has to guess which loader
    // identity the probe's dynamic import will land on.
    const { withAppleToolProvider, createLocalAppleToolProvider } =
      await import('@agent-device/platform-apple/tool-provider');
    const selection = await withAppleToolProvider(
      createLocalAppleToolProvider({
        runCommand: async () => ({ stdout: '', stderr: '', exitCode: 1 }),
        simctl: {
          run: async (args) => {
            const [command, deviceId] = args as readonly string[];
            if (command !== 'listapps') return { stdout: '{}', stderr: '', exitCode: 0 };
            simctl.calls.push(deviceId!);
            const entry = simctl.listapps.find((l) => l.deviceId === deviceId);
            return { stdout: entry ? JSON.stringify(entry.apps) : '{}', stderr: '', exitCode: 0 };
          },
        },
        devicectl: { run: async () => ({ stdout: '', stderr: '', exitCode: 1 }) },
      }),
      () =>
        withDeviceInventoryContext({ ...gateways, requestScope: testRequestScope }, () =>
          resolveTargetDeviceSelection(
            { platform: 'ios' },
            { env: process.env, appleSimulatorAppTarget: 'com.example.demo' },
          ),
        ),
    );

    expect(selection.device.id).toBe('sim-b');
    expect(selection.reason).toBe('single-app-installed-local');
    expect(selection.source).toBe('local');
    expect(selection.candidateCount).toBe(1);
    expect([...simctl.calls].sort()).toEqual(['sim-a', 'sim-b']);
  });

  test.each([
    ['native', 'host-mac:app:com.apple.textedit'],
    ['xctest', 'host-mac'],
  ] as const)(
    'a %s backend open of a named Mac app selects device %s',
    async (backend, expectedId) => {
      const mac: DeviceInfo = {
        platform: 'apple',
        appleOs: 'macos',
        id: 'host-mac',
        name: 'Host Mac',
        kind: 'device',
        target: 'desktop',
        booted: true,
      };
      const modules: InventoryPlatformModule[] = PLATFORMS.map((family) => ({
        family,
        loadInventory: async () => source(family === 'apple' ? [mac] : []),
      }));
      const gateways = await attachAppleSelectionProbes({
        registry: createPlatformModuleRegistry(modules, (family) =>
          missingOptionalPlatformError(family, CORE_VERSION),
        ),
        loadHost: async () => testInventoryHost,
        env: { AGENT_DEVICE_MACOS_APP_BACKEND: backend },
      });

      const selection = await withDeviceInventoryContext(
        { ...gateways, requestScope: testRequestScope },
        () =>
          resolveTargetDeviceSelection(
            { platform: 'macos' },
            { env: {}, appDeviceTarget: 'com.apple.textedit' },
          ),
      );

      expect(selection.device.id).toBe(expectedId);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'keeps APKSim instances when ADB is missing or fails in a sweep, and reports an explicit ADB failure',
    async () => {
      const home = await fs.realpath(await mkdtempForTest('ad-'));
      onTestFinished(async () => await fs.rm(home, { recursive: true, force: true }));
      const run = path.join(home, '.apksim', 'run');
      await fs.mkdir(path.join(run, 'stopped'), { recursive: true });
      await fs.mkdir(path.join(run, 'live'));
      const pings: string[] = [];
      const server = net.createServer((socket) =>
        socket.on('data', (data) => {
          pings.push(data.toString());
          socket.end('OK 4\npong');
        }),
      );
      server.listen(path.join(run, 'live', 'control.sock'));
      await once(server, 'listening');
      onTestFinished(() => void server.close());

      const discover = async (
        request: DeviceInventoryRequest,
        adb: 'failing' | 'missing',
        emit: PlatformRequestScope['diagnostics']['emit'] = () => {},
      ) => {
        const modules: InventoryPlatformModule[] = PLATFORMS.map((family) =>
          family === 'android'
            ? createAndroidInventoryModule({ sdkRoots: [] })
            : { family, loadInventory: async () => source([]) },
        );
        const gateways = await attachAppleSelectionProbes({
          registry: createPlatformModuleRegistry(modules, (family) =>
            missingOptionalPlatformError(family, CORE_VERSION),
          ),
          loadHost: async () => ({
            ...testInventoryHost,
            homeDirectory: home,
            commands: {
              which: async (tool) => (adb === 'failing' && tool === 'adb' ? 'adb' : undefined),
              run: async (_request: HostCommandRequest) => ({
                stdout: '',
                stderr: 'adb server failed',
                exitCode: 1,
              }),
            },
          }),
          env: {},
        });
        const devices = await gateways.localOnly.discover(request, {
          ...testRequestScope,
          diagnostics: { emit },
        });
        return devices.map(({ id, booted }) => `${id} ${booted}`);
      };
      const list = { includeAppSimulators: true } as const;

      const emit = vi.fn<PlatformRequestScope['diagnostics']['emit']>();
      expect(await discover(list, 'failing', emit)).toEqual([
        'apksim:live true',
        'apksim:stopped false',
      ]);
      expect(emit).toHaveBeenCalledWith({
        level: 'warn',
        phase: 'android_adb_inventory_failed',
        data: { code: 'COMMAND_FAILED' },
      });
      await expect(
        discover({ ...list, platform: 'android', booted: false }, 'failing'),
      ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
      expect(await discover({ ...list, platform: 'android', booted: false }, 'missing')).toEqual([
        'apksim:stopped false',
      ]);
      await expect(
        discover({ ...list, platform: 'android', serial: 'phone' }, 'failing'),
      ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
      await expect(
        discover(
          {
            ...list,
            platform: 'android',
            booted: true,
            androidSerialAllowlist: ['apksim:stopped'],
          },
          'missing',
        ),
      ).rejects.toMatchObject({ code: 'TOOL_MISSING' });

      // A daemon policy that allows only an ADB serial: no instance is read, and ADB's error stays.
      pings.length = 0;
      await expect(
        discover({ ...list, platform: 'android', appSimulatorAllowlist: ['phone'] }, 'failing'),
      ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
      expect(
        await discover({ ...list, appSimulatorAllowlist: ['apksim:live'] }, 'failing'),
      ).toEqual(['apksim:live true']);
      expect(pings).toHaveLength(1);

      pings.length = 0;
      for (const projection of [{ target: 'tv' }, { kind: 'device' }] as const) {
        await expect(
          discover({ ...list, platform: 'android', ...projection }, 'missing'),
        ).rejects.toMatchObject({ code: 'TOOL_MISSING' });
        expect(
          await discover(
            { ...list, platform: 'android', serial: 'apksim:live', ...projection },
            'missing',
          ),
        ).toEqual([]);
      }
      expect(pings).toEqual([]);
    },
  );
});
