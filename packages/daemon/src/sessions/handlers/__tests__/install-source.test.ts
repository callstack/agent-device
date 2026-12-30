import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type {
  AppDeploymentResult,
  MaterializedAppSource,
} from '@agent-device/contracts/app-deployment-runtime';
import {
  type DeviceBinding,
  type RuntimeFacts,
  localRuntimeOwner,
  narrowDeviceBinding,
  providerRuntimeOwner,
} from '@agent-device/contracts/platform-runtime';
import { audioProbeRuntimeOperationFacts } from '@agent-device/contracts/audio-probe-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import { gestureRuntimeOperationFacts } from '@agent-device/contracts/gesture-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { voiceOverRuntimeOperationFacts } from '@agent-device/contracts/voiceover-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { EnsureReadyInput } from '@agent-device/contracts/device-readiness-runtime';
import { screenshotRuntimeOperationFacts } from '@agent-device/contracts/screenshot-runtime';
import { scrollRuntimeOperationFacts } from '@agent-device/contracts/scroll-runtime';
import { snapshotRuntimeOperationFacts } from '@agent-device/contracts/snapshot-runtime';
import { touchRuntimeOperationFacts } from '@agent-device/contracts/touch-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  createLiveTestHostEnvironment,
  mkdtempForTestSync,
  unavailableApplicationLifecycleOperationFacts,
} from '@agent-device/test-kit';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { handleInstallFromSourceDeploymentCommand } from '../session-app-source-deployment.ts';

type SourceRuntimeOptions = Readonly<{
  materializationAvailable?: boolean;
  readinessAvailable?: boolean;
  readyDevice?: DeviceInfo;
  providerMode?: RuntimeFacts<PlatformRuntimeOperations>['device']['providerMode'];
}>;

function makeStore(): SessionStore {
  return new SessionStore(
    path.join(mkdtempForTestSync('agent-device-install-source-'), 'sessions'),
    createLiveTestHostEnvironment(),
  );
}

function makeSession(device: DeviceInfo): SessionState {
  return { name: 'default', createdAt: Date.now(), actions: [], device };
}

function makeRequest(
  source: NonNullable<DaemonRequest['meta']>['installSource'],
  flags?: DaemonRequest['flags'],
): DaemonRequest {
  return {
    token: 't',
    session: 'default',
    command: 'install_source',
    positionals: [],
    flags: flags ?? {},
    meta: { installSource: source },
  };
}

test('install_source materializes and deploys through the admitted ready runtime', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const materialize = vi.fn(async (): Promise<MaterializedAppSource> => ({
    installablePath: '/tmp/materialized/app.apk',
    cleanup: async () => {},
  }));
  const deploy = vi.fn(async (): Promise<AppDeploymentResult> => ({
    packageName: 'com.example.app',
    appName: 'App',
    launchTarget: 'com.example.app',
  }));
  const runtime = createSourceRuntime(session.device, materialize, deploy);

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'url', url: 'https://example.com/app.zip', headers: {} }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toEqual({
    ok: true,
    data: {
      packageName: 'com.example.app',
      appName: 'App',
      launchTarget: 'com.example.app',
      message: 'Installed: App',
    },
  });
  expect(runtime.inspectFacts).toHaveBeenCalledOnce();
  expect(runtime.bindCalls).toHaveBeenCalledTimes(2);
  expect(runtime.bindCalls.mock.calls[0]?.[1]).toMatchObject({
    required: ['ensureReady', 'materializeAppSource', 'deployMaterializedApp'],
  });
  // #4993: the route's exact readiness input — the composed launch stop, and nothing else.
  expect(runtime.ensureReady).toHaveBeenCalledWith({
    stopUnownedAndroidEmulatorLaunch: expect.any(Function),
  });
  expect(materialize).toHaveBeenCalledOnce();
  expect(deploy).toHaveBeenCalledOnce();
});

test('install_source hands readiness a launch stop that obeys a denied device-shutdown policy', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const materialize = vi.fn(async (): Promise<MaterializedAppSource> => ({
    installablePath: '/tmp/materialized/app.apk',
    cleanup: async () => {},
  }));
  const deploy = vi.fn(async (): Promise<AppDeploymentResult> => ({
    packageName: 'com.example.app',
  }));
  const runtime = createSourceRuntime(session.device, materialize, deploy);

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'url', url: 'https://example.com/app.zip', headers: {} }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    deviceShutdownDenied: true,
  });

  expect(response?.ok).toBe(true);
  // The route's denied-shutdown answer reaches the composed stop: it keeps the launch without
  // running the bound host stop, whatever the ownership answer would be.
  const stopLaunch = runtime.ensureReady.mock.calls[0]?.[0]?.stopUnownedAndroidEmulatorLaunch;
  expect(stopLaunch).toBeTypeOf('function');
  const stop = vi.fn(async () => 'stopped' as const);
  await expect(stopLaunch?.({ pid: 4112, device: session.device, stop })).resolves.toEqual({
    outcome: 'kept_running',
    reason: 'daemon-policy-denied',
  });
  expect(stop).not.toHaveBeenCalled();
});

test.each(['emulator-5554', 'emulator-5556'])(
  'install_source adopts readiness metadata before materialization and deployment (%s)',
  async (readyId) => {
    const store = makeStore();
    const session = makeSession({
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
      booted: false,
    });
    store.publish(session.name, session);
    const readyDevice = { ...session.device, id: readyId, booted: true };
    const staleOperation = async (): Promise<never> => {
      throw new AppError('COMMAND_FAILED', 'Deployment used the unready binding');
    };
    const initial = createSourceRuntime(session.device, staleOperation, staleOperation, {
      readyDevice,
    });
    const cleanup = vi.fn(async () => {});
    const ready = createSourceRuntime(
      readyDevice,
      async () => ({ installablePath: '/tmp/materialized/app.apk', cleanup }),
      async () => ({ packageName: 'com.example.app' }),
    );
    const bindDevice: BindDeviceRuntime = async (device, use) =>
      await (device.booted ? ready : initial).bindDevice(device, use);

    const response = await handleInstallFromSourceDeploymentCommand({
      platformServices: daemonPlatformServicesFixture(),
      req: makeRequest({ kind: 'path', path: '/tmp/app.apk' }),
      sessionName: session.name,
      sessionStore: store,
      inspectFacts: initial.inspectFacts,
      bindDevice,
    });

    expect(response).toMatchObject({ ok: true, data: { packageName: 'com.example.app' } });
    expect(initial.ensureReady).toHaveBeenCalledOnce();
    expect(ready.ensureReady).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  },
);

test('install_source rejects unavailable facts before binding or materializing', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const materialize = vi.fn(async (): Promise<MaterializedAppSource> => ({
    installablePath: '/tmp/materialized/app.apk',
    cleanup: async () => {},
  }));
  const runtime = createSourceRuntime(session.device, materialize, async () => ({}), {
    materializationAvailable: false,
  });

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'url', url: 'https://example.com/app.zip' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_OPERATION', details: { reason: 'owner-capability-missing' } },
  });
  expect(runtime.inspectFacts).toHaveBeenCalledOnce();
  expect(runtime.bindCalls).not.toHaveBeenCalled();
  expect(runtime.ensureReady).not.toHaveBeenCalled();
  expect(materialize).not.toHaveBeenCalled();
});

test('install_source fails closed when a provider owner does not expose readiness', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'android',
    id: 'provider:android:lease-a',
    name: 'Provider Android',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const localMaterialization = vi.fn(async (): Promise<MaterializedAppSource> => ({
    installablePath: '/tmp/local-fallback.apk',
    cleanup: async () => {},
  }));
  const runtime = createSourceRuntime(session.device, localMaterialization, async () => ({}), {
    providerMode: 'provider-runtime',
    readinessAvailable: false,
  });

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'url', url: 'https://example.com/app.zip' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_OPERATION', details: { reason: 'owner-capability-missing' } },
  });
  expect(runtime.inspectFacts).toHaveBeenCalledOnce();
  expect(runtime.bindCalls).not.toHaveBeenCalled();
  expect(runtime.ensureReady).not.toHaveBeenCalled();
  expect(localMaterialization).not.toHaveBeenCalled();
});

test('deployment handlers use the runtime readiness route without a legacy device-ready adapter', () => {
  const deploymentSources = [
    readFileSync(new URL('../session-app-deployment.ts', import.meta.url), 'utf8'),
    readFileSync(new URL('../session-app-source-deployment.ts', import.meta.url), 'utf8'),
  ].join('\n');

  // Keep all module syntaxes out of this handler family. A legacy adapter import would make
  // provider-owned missing readiness silently fall back to local execution before binding.
  expect(deploymentSources).not.toMatch(
    /(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*['"][^'"]*device-ready(?:\.ts)?['"]/,
  );
  expect(deploymentSources).not.toMatch(/\bensureDeviceReady\b/);
  expect(deploymentSources).not.toMatch(/ensureReady\s*:\s*true/);
  expect(deploymentSources).not.toMatch(/\brequireCommandSupported\b/);
  expect(deploymentSources).not.toMatch(/\binstallProviderDevice(?:App|InstallablePath)\b/);
  expect(deploymentSources).toContain('readyMaterializeAndDeployAppUse');
  expect(deploymentSources).toContain('readySendPushNotificationUse');
});

test('install_source cleans materialized paths when deployment fails after admission', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const cleanup = vi.fn(async () => {});
  const runtime = createSourceRuntime(
    session.device,
    async () => ({ installablePath: '/tmp/materialized/app.apk', cleanup }),
    async () => {
      throw new AppError('COMMAND_FAILED', 'provider deployment failed');
    },
  );

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'url', url: 'https://example.com/app.zip' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toMatchObject({ ok: false, error: { code: 'COMMAND_FAILED' } });
  expect(runtime.inspectFacts).toHaveBeenCalledOnce();
  expect(runtime.bindCalls).toHaveBeenCalledTimes(2);
  expect(runtime.ensureReady).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
});

test('install_source preserves the Android identity failure when its runtime cannot resolve one', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const runtime = createSourceRuntime(
    session.device,
    async () => ({ installablePath: '/tmp/materialized/app.apk', cleanup: async () => {} }),
    async () => ({}),
  );

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'url', url: 'https://example.com/app.zip' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toMatchObject({ ok: false, error: { code: 'COMMAND_FAILED' } });
  if (response.ok) return;
  expect(response.error.message).toMatch(/identity could not be resolved/i);
});

test('install_source returns the typed iOS artifact identity supplied by its runtime', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'apple',
    appleOs: 'ios',
    id: 'sim-1',
    name: 'iPhone',
    kind: 'simulator',
    booted: true,
  });
  store.publish(session.name, session);
  const runtime = createSourceRuntime(
    session.device,
    async () => ({
      installablePath: '/tmp/AgentDeviceTester.app',
      bundleId: 'com.callstack.agentdevicelab',
      appName: 'Agent Device Tester',
      cleanup: async () => {},
    }),
    async () => ({}),
  );

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'path', path: '/tmp/AgentDeviceTester.app' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toEqual({
    ok: true,
    data: {
      appName: 'Agent Device Tester',
      bundleId: 'com.callstack.agentdevicelab',
      launchTarget: 'com.callstack.agentdevicelab',
      message: 'Installed: Agent Device Tester',
    },
  });
});

// The session's device carries the INTERNAL `apple` platform while `--platform` names the PUBLIC
// leaf, and a remote command's device resolution writes that leaf into the flags of every install
// it dispatches (#2962). Comparing the two axes by string equality refused the install of the very
// session it targeted, and printed the internal `apple` token the public axis is not allowed to
// emit (ADR 0009).
test('install_source accepts the public leaf selector of an Apple session it is bound to', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'apple',
    appleOs: 'ios',
    id: 'sim-1',
    name: 'iPhone',
    kind: 'simulator',
    booted: true,
  });
  store.publish(session.name, session);
  const runtime = createSourceRuntime(
    session.device,
    async () => ({
      installablePath: '/tmp/App.app',
      bundleId: 'com.example.app',
      appName: 'App',
      cleanup: async () => {},
    }),
    async () => ({}) as never,
  );

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'path', path: '/tmp/App.app' }, { platform: 'ios' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response.ok).toBe(true);
});

test('install_source still refuses a leaf selector that names a different platform than the session', async () => {
  const store = makeStore();
  const session = makeSession({
    platform: 'apple',
    appleOs: 'ios',
    id: 'sim-1',
    name: 'iPhone',
    kind: 'simulator',
    booted: true,
  });
  store.publish(session.name, session);
  const runtime = createSourceRuntime(
    session.device,
    async () => ({ installablePath: '/tmp/App.app', cleanup: async () => {} }),
    async () => ({}) as never,
  );

  const response = await handleInstallFromSourceDeploymentCommand({
    platformServices: daemonPlatformServicesFixture(),
    req: makeRequest({ kind: 'path', path: '/tmp/App.app' }, { platform: 'android' }),
    sessionName: session.name,
    sessionStore: store,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });

  expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
  if (response.ok) return;
  expect(response.error.message).toContain('bound to ios');
  expect(response.error.message).not.toContain('apple');
});

function createSourceRuntime(
  device: DeviceInfo,
  materializeAppSource: PlatformRuntimeOperations['materializeAppSource'],
  deployMaterializedApp: PlatformRuntimeOperations['deployMaterializedApp'],
  options: SourceRuntimeOptions = {},
) {
  const facts = sourceRuntimeFacts(device, options);
  const ensureReady = vi.fn(
    async (_input?: EnsureReadyInput) => options.readyDevice ?? { ...device, booted: true },
  );
  const binding = sourceRuntimeBinding({
    device,
    facts,
    ensureReady,
    materializeAppSource,
    deployMaterializedApp,
  });
  const inspectFacts = vi.fn(async () => facts) satisfies InspectDeviceRuntimeFacts;
  const bindCalls = vi.fn(async (_device, use) => narrowDeviceBinding(binding, use));
  const bindDevice = bindCalls as unknown as BindDeviceRuntime;
  return { inspectFacts, bindDevice, bindCalls, ensureReady };
}

function sourceRuntimeFacts(
  device: DeviceInfo,
  options: SourceRuntimeOptions,
): RuntimeFacts<PlatformRuntimeOperations> {
  const unavailable = Object.freeze({
    available: false,
    reason: 'owner-capability-missing',
  } as const);
  const materializationAvailable = options.materializationAvailable !== false;
  const readinessAvailable = options.readinessAvailable !== false;
  return {
    device: {
      family: device.platform,
      ...(device.appleOs === undefined ? {} : { appleOs: device.appleOs }),
      kind: device.kind,
      ...(device.target === undefined ? {} : { target: device.target }),
      providerMode: options.providerMode ?? 'local',
    },
    operations: {
      ...unavailableApplicationLifecycleOperationFacts,
      accessibilityAudit: unavailable,
      appLogInspect: unavailable,
      appLogDoctor: unavailable,
      appLogStart: unavailable,
      appLogReattach: unavailable,
      appLogCleanup: unavailable,
      appState: unavailable,
      listApps: unavailable,
      ...snapshotRuntimeOperationFacts({
        capture: unavailable,
        customActions: unavailable,
        withoutActiveApp: unavailable,
      }),
      ...screenshotRuntimeOperationFacts({ capture: unavailable }),
      findText: unavailable,
      querySelector: unavailable,
      setViewport: unavailable,
      focusPoint: unavailable,
      typeText: unavailable,
      ...touchRuntimeOperationFacts({
        unsupported: unavailable,
        tap: unavailable,
        longPress: unavailable,
        fill: unavailable,
      }),
      ...gestureRuntimeOperationFacts({ unsupported: unavailable }),
      ...scrollRuntimeOperationFacts({ scroll: unavailable }),
      readTextAtPoint: unavailable,
      back: unavailable,
      setOrientation: unavailable,
      unlockOrientation: unavailable,
      tvRemote: unavailable,
      ...voiceOverRuntimeOperationFacts(unavailable),
      ...keyboardRuntimeOperationFacts({ unsupported: unavailable }),
      ...clipboardRuntimeOperationFacts({ unsupported: unavailable }),
      ...systemButtonRuntimeOperationFacts({ unsupported: unavailable }),
      setFoldPose: unavailable,
      sendTelephonyEvent: unavailable,
      pullDebugCrashes: unavailable,
      triggerAppEvent: unavailable,
      setSetting: unavailable,
      readSetting: unavailable,
      readAlert: unavailable,
      awaitAlert: unavailable,
      acceptAlert: unavailable,
      dismissAlert: unavailable,
      deployApp: unavailable,
      materializeAppSource: materializationAvailable ? { available: true } : unavailable,
      deployMaterializedApp: materializationAvailable ? { available: true } : unavailable,
      sendPushNotification: unavailable,
      pullAppGroupFile: unavailable,
      uninstallApp: unavailable,
      networkDump: unavailable,
      screenRecordingStart: unavailable,
      screenRecordingReattach: unavailable,
      screenRecordingCleanup: unavailable,
      ...audioProbeRuntimeOperationFacts({
        microphone: unavailable,
        capture: unavailable,
        query: unavailable,
      }),
      ...perfRuntimeOperationFacts({
        frames: unavailable,
        memorySample: unavailable,
        memorySnapshot: unavailable,
        nativeCapture: unavailable,
        profileReport: unavailable,
      }),
      ensureReady: readinessAvailable ? { available: true } : unavailable,
      bootTarget: unavailable,
      bootTargetHeadless: unavailable,
      shutdownTarget: unavailable,
    },
  };
}

function sourceRuntimeBinding(params: {
  device: DeviceInfo;
  facts: RuntimeFacts<PlatformRuntimeOperations>;
  ensureReady: PlatformRuntimeOperations['ensureReady'];
  materializeAppSource: PlatformRuntimeOperations['materializeAppSource'];
  deployMaterializedApp: PlatformRuntimeOperations['deployMaterializedApp'];
}): DeviceBinding<PlatformRuntimeOperations> {
  const { device, facts, ensureReady, materializeAppSource, deployMaterializedApp } = params;
  return {
    device,
    owner:
      facts.device.providerMode === 'provider-runtime'
        ? providerRuntimeOwner('test-provider', 'lease-a')
        : localRuntimeOwner(device.platform),
    facts,
    operations: {
      ...(facts.operations.ensureReady.available ? { ensureReady } : {}),
      ...(facts.operations.materializeAppSource.available
        ? { materializeAppSource, deployMaterializedApp }
        : {}),
    },
    [Symbol.asyncDispose]: async () => {},
  };
}
