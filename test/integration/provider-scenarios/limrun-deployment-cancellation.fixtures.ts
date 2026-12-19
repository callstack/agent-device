import fs from 'node:fs';
import path from 'node:path';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { createLimrunRuntime, type LimrunRuntimeDependencies } from '@agent-device/limrun/runtime';
import { limrunTestDependencies } from '../../../src/platform-runtime-gateway.fixtures.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTestSync } from '@agent-device/test-kit';

export const LIMRUN_IOS_APPS = [
  { bundleId: 'com.apple.Preferences', name: 'Settings', installType: 'System' },
  { bundleId: 'com.example.ios', name: 'Example', installType: 'User' },
];

export async function bindLimrunDeployment(
  platform: 'android' | 'ios',
  signal: AbortSignal,
  ios: LimrunRuntimeDependencies['ios'] = limrunTestDependencies.ios,
) {
  const registration = createLimrunRuntime(
    {
      instances: {
        [platform]: {
          apiUrl: 'https://limrun.example.test',
          token: 'instance-token',
          adbUrl: 'wss://limrun.example.test/adb',
        },
      },
    },
    limrunDependencies(ios),
    {
      includePlatformModule: true,
    },
  );
  const device = await allocatedDevice(registration.runtime, lease(platform));
  const events: string[] = [];
  let artifactPath: string | undefined;
  const deployment = {
    resolveAppBundleId: async () => 'com.example.ios',
    resolveAppPackage: async () => 'com.example.android',
    prepareArtifact: async (input: { source: { path: string } }) => {
      events.push('prepare');
      artifactPath = input.source.path + '.prepared';
      fs.copyFileSync(input.source.path, artifactPath);
      const preparedPath = artifactPath;
      return {
        installablePath: preparedPath,
        bundleId: 'com.example.ios',
        packageName: 'com.example.android',
        cleanup: async () => {
          events.push('cleanup');
          fs.rmSync(preparedPath);
        },
      };
    },
    withInvalidatedAppResolutionCache: async (
      _device: unknown,
      operation: () => Promise<unknown>,
    ) => operation(),
  };
  const owner = await registration.platformModule.loadRuntime({
    appleTools: {
      run: async () => {
        events.push('uninstall');
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
    androidTools: {
      runAdb: async () => {
        events.push('uninstall');
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
    appleDeployment: deployment,
    androidDeployment: deployment,
    deviceReadiness: {
      appleAutomation: {
        wasRecentlyObservedBooted: async () => true,
        keepHot: () => {},
        markBooted: () => {},
      },
    },
    snapshot: {
      captureSurface: async () => ({
        backend: 'xctest' as const,
        producer: 'appium-source' as const,
        nodes: [],
      }),
      presentIosAcquisition: async () => ({
        backend: 'xctest' as const,
        producer: 'appium-source' as const,
        nodes: [],
      }),
    },
  } as unknown as PlatformRuntimeHost);
  const binding = await owner.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  const deployApp = binding.operations.deployApp;
  if (!deployApp) throw new Error('Expected active Limrun deployment operation');
  const appDirectory = mkdtempForTestSync('agent-device-limrun-deployment-cancellation-');
  const appPath = path.join(appDirectory, platform === 'ios' ? 'Demo.ipa' : 'demo.apk');
  fs.writeFileSync(appPath, 'fixture');

  const shutdown = async () => {
    await registration.runtime.shutdown();
    fs.rmSync(appDirectory, { recursive: true, force: true });
  };
  return {
    binding,
    events,
    artifactExists: () => artifactPath !== undefined && fs.existsSync(artifactPath),
    materialize: async () => {
      const materialize = binding.operations.materializeAppSource;
      if (!materialize) throw new Error('Expected materialization operation');
      return await materialize({ source: { kind: 'path', path: appPath } });
    },
    deploy: async (replaceExisting = false) =>
      await deployApp({
        app: platform === 'ios' ? 'com.example.ios' : 'com.example.android',
        appPath,
        replaceExisting,
      }),
    shutdown,
    dispose: async () => {
      try {
        await binding[Symbol.asyncDispose]();
      } finally {
        await shutdown();
      }
    },
  };
}

async function allocatedDevice(
  runtime: ReturnType<typeof createLimrunRuntime>,
  deviceLease: DeviceLease,
): Promise<DeviceInfo> {
  const allocation = await runtime.leaseLifecycle.allocate?.(deviceLease);
  const device = allocation?.device;
  if (!device || typeof device !== 'object') throw new Error('Expected allocated Limrun device');
  return device as DeviceInfo;
}

function lease(platform: 'android' | 'ios'): DeviceLease {
  return {
    leaseId: `limrun-cancel-${platform}`,
    tenantId: 'team-a',
    runId: 'run-a',
    backend: platform === 'ios' ? 'ios-instance' : 'android-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60_001,
  };
}

function limrunDependencies(ios: LimrunRuntimeDependencies['ios']): LimrunRuntimeDependencies {
  return {
    clientVersion: 'test',
    android: {
      bindPerformance: async () => {
        throw new Error('Unexpected performance binding');
      },
      bindDeployment: async (device, _adb, request) => {
        const { createAndroidAppDeploymentOperations } =
          await import('@agent-device/platform-android/mechanics');
        return createAndroidAppDeploymentOperations({ ...request, device });
      },
      createInteractor: () => ({}) as never,
      createPortReverse: async () => ({
        ensure: async () => {},
        remove: async () => {},
        removeAllOwned: async () => {},
      }),
      inferAppName: async () => 'Example',
      listApps: async () => [],
      getForegroundApp: async () => undefined,
      getKeyboardState: async () => ({ visible: false, inputOwner: 'unknown' }),
      dismissKeyboard: async () => ({
        visible: false,
        inputOwner: 'unknown',
        attempts: 0,
        wasVisible: false,
        dismissed: false,
      }),
      readLogs: async () => '',
      forceStopApp: async () => {},
      deviceAdbInvocation: (serial: string, command: readonly string[]) => ({
        target: { selector: { kind: 'serial', serial }, server: { kind: 'ambient' } },
        command,
      }),
      hostAdbInvocation: (command: readonly string[]) => ({
        target: { selector: { kind: 'unspecified' }, server: { kind: 'ambient' } },
        command,
      }),
      classifyAdbFailure: () => undefined,
      createAdbRoute: () => ({ androidAdbRoute: true }),
      closeAdbRoute: async () => {},
      excludeHostSerial: () => () => {},
      adbError: async (message) => new Error(message) as never,
    },
    host: {
      runAdb: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      downloadFile: async () => undefined,
    },
    ios,
  };
}
