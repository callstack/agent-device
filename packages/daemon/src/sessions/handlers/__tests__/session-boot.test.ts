import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { beforeEach, test, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import {
  mockResolveTargetDevice,
  mockEnsureDeviceReady,
  makeSessionStore,
  makeSession,
  noopInvoke,
} from '../../../__tests__/support/handlers/session-test-harness.ts';
import { createUnavailablePlatformRuntimeFacts } from '@agent-device/contracts/platform-runtime-unavailable';
import { applicationLifecycleOperationFacts } from '@agent-device/contracts/application-lifecycle-runtime';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { handleBootCommand } from '../session-boot.ts';
import { resolveTargetDeviceSelection } from '@agent-device/device-selection/dispatch-resolve';
import type { SessionState } from '../../../core/session-state.ts';
import {
  handleSessionCommands,
  mockBindDeviceRuntime,
  mockEnsureReadyHeadlessRuntime,
  mockEnsureReadyRuntime,
  mockInspectDeviceRuntimeFacts,
} from '../../../__tests__/support/handlers/session-command-harness.ts';
import {
  mkdtempForTestSync,
  bindTestCommandHost,
  createTestHostEnvironment,
  publishDaemonRegistration,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { SessionStore } from '../../../core/session-store.ts';
import { composeAndroidEmulatorLaunchStop } from '../../android-emulator-launch-stop.ts';
import { createAndroidRuntimeModule } from '@agent-device/platform-android';
import { inertAudioProbeHost } from '@agent-device/host-kit/audio-probe-fixtures';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { AndroidEmulatorTerminateConfirmation } from '@agent-device/contracts/device-readiness-runtime';
import { canonicalLocalDeviceKey } from '@agent-device/daemon-contracts/device-claims';
import { deviceIdentity, type DeviceInfo } from '@agent-device/kernel/device';

const { emitDiagnostic } = vi.hoisted(() => ({ emitDiagnostic: vi.fn() }));
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic };
});

bindTestCommandHost();

// #4993: a failed boot settles the emulator it launched only through its composed stop, which
// proves no other session or claim owns the device under the device's claim lock before it runs
// the bound host stop. The race runs through the real `boot` route; the integration cases run the
// real Android readiness runtime against the real composed stop over a synthetic host.

/** The AVD as inventory lists it while stopped: addressed by its AVD name, not booted. */
const STOPPED_AVD: DeviceInfo = {
  platform: 'android',
  id: 'pixel-avd',
  name: 'Pixel_9_API_37',
  kind: 'emulator',
  booted: false,
};

/** The same emulator once it runs: the serial ownership is recorded under. */
const BOOTED_EMULATOR: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel_9_API_37',
  kind: 'emulator',
  booted: true,
};

/** The pid the host reports for the emulator process the boot launched. */
const LAUNCH_PID = 4112;

/** The error the boot probe fails with, which must stay the reported failure. */
const BOOT_FAILURE = 'boot probe failed';

function createLaunchStopRoutedSession() {
  const stateDir = mkdtempForTestSync('agent-device-boot-launch-stop-');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_DEVICE_CLAIMS_DIR: path.join(stateDir, 'claims'),
  };
  const sessionStore = new SessionStore(path.join(stateDir, 'sessions'), {
    env,
    cwd: process.cwd(),
  });
  return {
    env,
    stateDir,
    sessionStore,
    seedForeignLiveClaim: (device: DeviceInfo) => seedForeignLiveClaim(env, device),
  };
}

/**
 * Writes the claim another daemon's session holds for `device`, owned by a live process of its own
 * (this test process's parent), in the claims dir the case's environment selects. This is the
 * second client's acquisition in the #4993 race.
 */
function seedForeignLiveClaim(env: NodeJS.ProcessEnv, device: DeviceInfo): void {
  const deviceKey = canonicalLocalDeviceKey(deviceIdentity(device));
  const stateDir = mkdtempForTestSync('agent-device-boot-launch-stop-foreign-');
  fs.mkdirSync(env.AGENT_DEVICE_CLAIMS_DIR!, { recursive: true });
  fs.writeFileSync(
    path.join(
      env.AGENT_DEVICE_CLAIMS_DIR!,
      `${crypto.createHash('sha256').update(deviceKey).digest('hex')}.json`,
    ),
    JSON.stringify({
      schemaVersion: 3,
      deviceKey,
      device: { ...deviceIdentity(device), name: device.name },
      session: 'foreign-holder',
      workspace: '/workspaces/foreign',
      stateDir,
      ownerPid: process.ppid,
      ownerStartTime: null,
      ownerToken: 'foreign-token',
      createdAtMs: 1,
      updatedAtMs: Date.now(),
      claimOwnerKind: 'open-session',
    }),
  );
  publishDaemonRegistration(stateDir, { pid: process.ppid, startTime: null });
}

/** The bound host stop as a case sees it: the process boundary itself, recorded and steered. */
function hostStop(confirmation: AndroidEmulatorTerminateConfirmation = 'stopped') {
  return vi.fn(async () => confirmation);
}

function launchStopDiagnostics(): Array<Record<string, unknown>> {
  return emitDiagnostic.mock.calls
    .map(([diagnostic]) => diagnostic as { phase?: string; data?: Record<string, unknown> })
    .filter((diagnostic) => diagnostic?.phase === 'android_emulator_launch_stop')
    .map((diagnostic) => diagnostic.data as Record<string, unknown>);
}

/**
 * Runs the real `boot` route against a stopped AVD. The readiness stand-in stands in for the
 * Android readiness runtime: it reports this request's launch, lets the case act between the
 * launch and the failure, hands the route's composed stop the launch and the bound host stop
 * exactly where readiness hands them, and then fails the boot probe.
 */
async function runBootRoute(params: {
  sessionStore: SessionStore;
  env: NodeJS.ProcessEnv;
  /** What happens after the launch and before the probe fails. */
  betweenLaunchAndFailure: () => Promise<void>;
}): Promise<{ message: string; stop: ReturnType<typeof hostStop> }> {
  mockResolveTargetDevice.mockResolvedValue(STOPPED_AVD);
  const stop = hostStop();
  mockEnsureReadyRuntime.mockImplementation(async (input) => {
    await params.betweenLaunchAndFailure();
    await input.stopUnownedAndroidEmulatorLaunch?.({
      pid: LAUNCH_PID,
      device: BOOTED_EMULATOR,
      stop,
    });
    throw new AppError('COMMAND_FAILED', BOOT_FAILURE, { reason: 'BOOT_COMMAND_FAILED' });
  });
  try {
    const response = await handleSessionCommands({
      host: createTestHostEnvironment({ env: params.env }),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      sessionStore: params.sessionStore,
      req: {
        token: 't',
        command: 'boot',
        session: 'default',
        positionals: [],
        flags: { platform: 'android', device: 'Pixel_9_API_37' },
        meta: { requestId: 'boot-launch-stop' },
      },
      sessionName: 'default',
      logPath: path.join(params.sessionStore.resolveDaemonStateDir(), 'daemon.log'),
      invoke: noopInvoke,
    });
    if (response?.ok) throw new Error('expected the boot to fail');
    return { message: response?.ok === false ? response.error.message : '', stop };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { message: error.message, stop };
  } finally {
    mockEnsureReadyRuntime.mockReset();
  }
}

/**
 * The real Android readiness runtime against the real composed stop, over a synthetic host whose
 * emulator ports are the process boundary: the boot probe fails after the launch, and the
 * settlement runs the whole seam — readiness delegates, the guard answers from real session and
 * claim state, and only an unowned launch reaches the host stop.
 */
async function runRealReadinessBoot(params: {
  sessionStore: SessionStore;
  command: string;
  /** What the second inventory pass reports: the booting emulator, plus any acquisition it seeds. */
  discoverAfterLaunch: () => Promise<DeviceInfo[]>;
}): Promise<{ terminate: ReturnType<typeof vi.fn>; failure: AppError }> {
  const terminate = vi.fn(async () => 'stopped' as const);
  let discoveries = 0;
  const host = {
    androidTools: { probeClipboardShellSupport: async () => 'supported' as const },
    processTransports: { resolve: async () => ({ mode: 'local' as const }) },
    localInteractors: { resolve: async () => ({}) },
    audioProbe: inertAudioProbeHost(),
    screenRecording: {
      android: {
        resolve: async () => ({
          mode: 'local' as const,
          start: async () => {
            throw new Error('unused');
          },
          signal: async () => true,
          isRunning: async () => false,
          exists: async () => false,
          pull: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
          remove: async () => true,
          readManifest: async () => undefined,
          writeManifest: async () => {},
          removeManifest: async () => {},
        }),
      },
    },
    commands: {
      which: async () => 'tool',
      run: async () => ({ stdout: '', stderr: 'error: closed', exitCode: 1 }),
    },
    toolchains: { prepare: async () => {} },
    clock: { now: () => Date.now(), sleep: async () => {} },
    deviceReadiness: {
      androidEmulator: {
        discover: async () => {
          discoveries += 1;
          return discoveries === 1 ? [STOPPED_AVD] : await params.discoverAfterLaunch();
        },
        launch: async () => LAUNCH_PID,
        terminate,
      },
    },
  } as unknown as PlatformRuntimeHost;

  const runtime = await (
    await createAndroidRuntimeModule({ bindAdbHost: async () => {} })
  ).loadRuntime(host);
  const binding = await runtime.bind({
    device: STOPPED_AVD,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit: () => {} },
      progress: { report: () => {} },
    },
  });
  try {
    const failure = await binding.operations
      .bootTarget?.({
        deadlineAtMs: Date.now() + 30_000,
        stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
          sessionStore: params.sessionStore,
          sessionName: 'default',
          workspace: process.cwd(),
          command: params.command,
          callerCwd: process.cwd(),
          deviceShutdownDenied: false,
        }),
      })
      .catch((error: unknown) => error);
    if (!(failure instanceof AppError)) throw new Error('expected the boot to fail');
    return { terminate, failure };
  } finally {
    await binding[Symbol.asyncDispose]();
  }
}

beforeEach(() => {
  emitDiagnostic.mockClear();
});

test('boot requires session or explicit selector', async () => {
  const sessionStore = makeSessionStore();
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: {},
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });
  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
  }
});

test('boot prefers explicit device selector over active session device', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'default';
  sessionStore.publish(
    sessionName,
    makeSession(sessionName, {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel Emulator',
      kind: 'emulator',
      booted: true,
    }),
  );
  const selectedDevice: SessionState['device'] = {
    platform: 'apple',
    id: 'sim-2',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    booted: true,
  };
  mockResolveTargetDevice.mockResolvedValue(selectedDevice);

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'boot',
      positionals: [],
      flags: { platform: 'ios', device: 'iPhone 17 Pro' },
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(true);
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledOnce();
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledWith(selectedDevice, ['bootTarget']);
  expect(mockBindDeviceRuntime).toHaveBeenCalledOnce();
  expect(mockBindDeviceRuntime).toHaveBeenCalledWith(selectedDevice, {
    required: ['bootTarget'],
    preferred: [],
  });
  expect(mockEnsureReadyRuntime).toHaveBeenCalledOnce();
  expect(mockEnsureReadyHeadlessRuntime).not.toHaveBeenCalled();
  expect(mockEnsureDeviceReady).not.toHaveBeenCalled();
  if (response && response.ok) {
    expect(response.data?.platform).toBe('ios');
    expect(response.data?.id).toBe('sim-2');
  }
});

test('boot --pick reaches selection and reports the picked device it started', async () => {
  const picked: SessionState['device'] = {
    platform: 'apple',
    id: 'sim-picked',
    name: 'iPhone 17',
    kind: 'simulator',
    target: 'mobile',
    booted: false,
  };
  const mockSelection = vi.mocked(resolveTargetDeviceSelection);
  mockSelection.mockResolvedValueOnce({
    device: picked,
    reason: 'newest-bootable-local',
    source: 'local',
    candidateCount: 3,
    bootOccurred: false,
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'ios', pick: 'newest' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore: makeSessionStore(),
    invoke: noopInvoke,
  });

  expect(response?.ok, JSON.stringify(response)).toBe(true);
  expect(mockSelection.mock.calls.at(-1)?.[1]).toMatchObject({
    androidAvdSelection: 'include-stopped',
    coldPick: { command: 'boot', pick: 'newest' },
  });
  if (!response?.ok) return;
  expect(response.data).toMatchObject({
    id: 'sim-picked',
    booted: true,
    selection: {
      reason: 'newest-bootable-local',
      source: 'local',
      candidateCount: 3,
      bootOccurred: true,
    },
  });
});

test('boot --timeout forwards a startup deadline to bootTarget (#3004)', async () => {
  const sessionStore = makeSessionStore();
  const selectedDevice: SessionState['device'] = {
    platform: 'apple',
    id: 'sim-timeout',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    booted: false,
  };
  mockResolveTargetDevice.mockResolvedValue(selectedDevice);

  const beforeMs = Date.now();
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'ios', device: 'iPhone 17 Pro', timeoutMs: 300_000 },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });
  const afterMs = Date.now();

  expect(response?.ok, JSON.stringify(response)).toBe(true);
  expect(mockEnsureReadyRuntime).toHaveBeenCalledOnce();
  const deadlineAtMs = mockEnsureReadyRuntime.mock.calls[0]?.[0]?.deadlineAtMs;
  expect(deadlineAtMs).toBeGreaterThanOrEqual(beforeMs + 300_000);
  expect(deadlineAtMs).toBeLessThanOrEqual(afterMs + 300_000);
});

test('boot without --timeout leaves the startup deadline unset', async () => {
  const sessionStore = makeSessionStore();
  const selectedDevice: SessionState['device'] = {
    platform: 'apple',
    id: 'sim-no-timeout',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    booted: false,
  };
  mockResolveTargetDevice.mockResolvedValue(selectedDevice);

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'ios', device: 'iPhone 17 Pro' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response?.ok, JSON.stringify(response)).toBe(true);
  expect(mockEnsureReadyRuntime).toHaveBeenCalledOnce();
  expect(mockEnsureReadyRuntime.mock.calls[0]?.[0]?.deadlineAtMs).toBeUndefined();
});

test('boot --headless admits a stopped Android emulator through facts and binds once', async () => {
  const sessionStore = makeSessionStore();
  const placeholder: SessionState['device'] = {
    platform: 'android',
    id: 'Pixel_9_Pro_XL',
    name: 'Pixel_9_Pro_XL',
    kind: 'emulator',
    target: 'mobile',
    booted: false,
  };
  mockResolveTargetDevice.mockResolvedValue(placeholder);
  mockEnsureReadyHeadlessRuntime.mockResolvedValue({
    ...placeholder,
    id: 'emulator-5554',
    booted: true,
  });
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'android', device: 'Pixel_9_Pro_XL', headless: true },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(true);
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledWith(placeholder, ['bootTargetHeadless']);
  expect(mockBindDeviceRuntime).toHaveBeenCalledOnce();
  expect(mockBindDeviceRuntime).toHaveBeenCalledWith(placeholder, {
    required: ['bootTargetHeadless'],
    preferred: [],
  });
  expect(mockEnsureReadyHeadlessRuntime).toHaveBeenCalledOnce();
  expect(mockEnsureReadyRuntime).not.toHaveBeenCalled();
  if (response && response.ok) {
    expect(response.data?.platform).toBe('android');
    expect(response.data?.id).toBe('emulator-5554');
    expect(response.data?.device).toBe('Pixel_9_Pro_XL');
  }
});

test('boot rejects the macOS host boot cell after one facts inspection and before binding', async () => {
  const sessionStore = makeSessionStore();
  const device: SessionState['device'] = {
    platform: 'apple',
    appleOs: 'macos',
    id: 'host-macos-local',
    name: 'Mac',
    kind: 'device',
    target: 'desktop',
    booted: true,
  };
  mockResolveTargetDevice.mockResolvedValue(device);

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'macos' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response?.ok).toBe(false);
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledOnce();
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledWith(device, ['bootTarget']);
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
});

test('boot admits a stopped Android emulator through normal readiness', async () => {
  const sessionStore = makeSessionStore();
  const placeholder: SessionState['device'] = {
    platform: 'android',
    id: 'Pixel_9_Pro_XL',
    name: 'Pixel_9_Pro_XL',
    kind: 'emulator',
    target: 'mobile',
    booted: false,
  };
  mockResolveTargetDevice.mockResolvedValue(placeholder);
  mockEnsureReadyRuntime.mockResolvedValue({
    ...placeholder,
    id: 'emulator-5554',
    booted: true,
  });
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'android', device: 'Pixel_9_Pro_XL' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(true);
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledWith(placeholder, ['bootTarget']);
  expect(mockBindDeviceRuntime).toHaveBeenCalledOnce();
  expect(mockEnsureReadyRuntime).toHaveBeenCalledOnce();
  if (response && response.ok) {
    expect(response.data?.platform).toBe('android');
    expect(response.data?.id).toBe('emulator-5554');
    expect(response.data?.device).toBe('Pixel_9_Pro_XL');
  }
});

test('boot forwards Android serial admission policy to readiness', async () => {
  const sessionStore = makeSessionStore();
  mockResolveTargetDevice.mockResolvedValue({
    platform: 'android',
    id: 'Pixel_9_Pro_XL',
    name: 'Pixel_9_Pro_XL',
    kind: 'emulator',
    target: 'mobile',
    booted: false,
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: {
        platform: 'android',
        serial: 'emulator-5554',
        androidDeviceAllowlist: 'emulator-5554',
      },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(true);
  // The exact readiness input: the serial admission policy, and #4993's composed launch stop.
  expect(mockEnsureReadyRuntime).toHaveBeenCalledWith({
    serial: 'emulator-5554',
    androidSerialAllowlist: ['emulator-5554'],
    stopUnownedAndroidEmulatorLaunch: expect.any(Function),
  });
  if (response && response.ok) {
    expect(response.data?.platform).toBe('android');
    expect(response.data?.id).toBe('emulator-5554');
    expect(response.data?.device).toBe('Pixel_9_Pro_XL');
  }
});

test('boot --headless requires avd selector when device cannot be resolved', async () => {
  const sessionStore = makeSessionStore();
  mockResolveTargetDevice.mockRejectedValue(
    new AppError('DEVICE_NOT_FOUND', 'The provider connection has no allocated instance.'),
  );
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'android', serial: 'emulator-5554', headless: true },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  expect(mockInspectDeviceRuntimeFacts).not.toHaveBeenCalled();
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/boot --headless requires --device <avd-name>/);
  }
});

test('boot --headless preserves an unallocated provider refusal for an active session', async () => {
  const sessionStore = makeSessionStore();
  sessionStore.publish(
    'default',
    makeSession('default', {
      platform: 'apple',
      appleOs: 'ios',
      id: 'limrun:ios:missing-lease',
      name: 'Limrun iOS',
      kind: 'simulator',
      booted: true,
    }),
  );
  const actual = await vi.importActual<
    typeof import('@agent-device/device-selection/dispatch-resolve')
  >('@agent-device/device-selection/dispatch-resolve');
  mockResolveTargetDevice.mockImplementation(actual.resolveTargetDevice);
  const local = vi.fn(async () => [sessionStore.get('default')!.device]);
  await expect(
    withTestDeviceInventory({ local }, () =>
      handleBootCommand({
        host: createTestHostEnvironment(),
        platformServices: daemonPlatformServicesFixture(),
        req: {
          token: 't',
          session: 'default',
          command: 'boot',
          positionals: [],
          flags: { headless: true },
          meta: { leaseProvider: 'limrun' },
        },
        sessionName: 'default',
        sessionStore,
        inspectFacts: mockInspectDeviceRuntimeFacts,
        bindDevice: (device, use, cache) => mockBindDeviceRuntime(device, use, cache),
      }),
    ),
  ).rejects.toMatchObject({
    code: 'DEVICE_NOT_FOUND',
    details: {
      reason: 'provider_instance_unallocated',
      hint: 'Run boot or open to allocate an instance. SDK callers allocate one with leases.allocate and pass its leaseId.',
    },
  });
  expect(local).not.toHaveBeenCalled();
  expect(mockInspectDeviceRuntimeFacts).not.toHaveBeenCalled();
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
});

test('boot --headless rejects non-Android selectors', async () => {
  const sessionStore = makeSessionStore();
  mockResolveTargetDevice.mockResolvedValue({
    platform: 'apple',
    appleOs: 'ios',
    id: 'sim-2',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    target: 'mobile',
    booted: false,
  });
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'ios', device: 'iPhone 17 Pro', headless: true },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/headless is supported only for Android emulators/i);
  }
});

test('boot keeps --target validation before facts inspection', async () => {
  const sessionStore = makeSessionStore();
  mockResolveTargetDevice.mockResolvedValue({
    platform: 'android',
    id: 'Pixel_9_Pro_XL',
    name: 'Pixel_9_Pro_XL',
    kind: 'emulator',
    target: 'mobile',
    booted: false,
  });
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'android', target: 'tv', device: 'Pixel_9_Pro_XL' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  expect(mockInspectDeviceRuntimeFacts).not.toHaveBeenCalled();
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  if (response && !response.ok) {
    expect(response.error.code).toBe('DEVICE_NOT_FOUND');
    expect(response.error.message).toMatch(/matching --target tv/i);
  }
});

test('boot rejects --headless outside Android directly', async () => {
  const device = {
    platform: 'apple' as const,
    appleOs: 'ios' as const,
    id: 'sim-1',
    name: 'iPhone',
    kind: 'simulator' as const,
    target: 'mobile' as const,
    booted: false,
  };
  mockResolveTargetDevice.mockResolvedValue(device);
  const response = await handleBootCommand({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'boot',
      positionals: [],
      flags: { platform: 'ios', headless: true },
    },
    sessionName: 'default',
    sessionStore: makeSessionStore(),
    inspectFacts: async () =>
      createUnavailablePlatformRuntimeFacts(device, localRuntimeOwner('apple'), {
        appLog: { available: false, reason: 'owner-capability-missing' },
        network: { available: false, reason: 'owner-capability-missing' },
        screenshot: { available: false, reason: 'owner-capability-missing' },
        viewport: { available: false, reason: 'owner-capability-missing' },
        focus: { available: false, reason: 'owner-capability-missing' },
        gesture: { available: false, reason: 'owner-capability-missing' },
        scroll: { available: false, reason: 'owner-capability-missing' },
        typeText: { available: false, reason: 'owner-capability-missing' },
        touch: { available: false, reason: 'owner-capability-missing' },
        elementText: { available: false, reason: 'owner-capability-missing' },
        back: { available: false, reason: 'owner-capability-missing' },
        orientation: { available: false, reason: 'owner-capability-missing' },
        tvRemote: { available: false, reason: 'owner-capability-missing' },
        keyboard: { available: false, reason: 'owner-capability-missing' },
        voiceOver: { available: false, reason: 'owner-capability-missing' },
        clipboard: { available: false, reason: 'owner-capability-missing' },
        systemButton: { available: false, reason: 'owner-capability-missing' },
        fold: { available: false, reason: 'owner-capability-missing' },
        telephony: { available: false, reason: 'owner-capability-missing' },
        triggerAppEvent: { available: false, reason: 'owner-capability-missing' },
        settings: { available: false, reason: 'owner-capability-missing' },
        readAlert: { available: false, reason: 'owner-capability-missing' },
        awaitAlert: { available: false, reason: 'owner-capability-missing' },
        acceptAlert: { available: false, reason: 'owner-capability-missing' },
        dismissAlert: { available: false, reason: 'owner-capability-missing' },
        microphone: { available: false, reason: 'owner-capability-missing' },
        audioProbeCapture: { available: false, reason: 'owner-capability-missing' },
        audioProbeQuery: { available: false, reason: 'owner-capability-missing' },
        readiness: { available: false, reason: 'unsupported-device-kind' },
        lifecycle: applicationLifecycleOperationFacts({
          resolveOpenTarget: { available: false, reason: 'owner-capability-missing' },
          prepareApplicationOpen: { available: false, reason: 'owner-capability-missing' },
          openApplication: { available: false, reason: 'owner-capability-missing' },
          applyRuntimeHints: { available: false, reason: 'owner-capability-missing' },
          clearRuntimeHints: { available: false, reason: 'owner-capability-missing' },
          closeApplication: { available: false, reason: 'owner-capability-missing' },
          finalizeApplicationClose: { available: false, reason: 'owner-capability-missing' },
          prepareAppleRunner: { available: false, reason: 'owner-capability-missing' },
          configureProviderPortReverse: {
            available: false,
            reason: 'owner-capability-missing',
          },
        }),
      }),
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/supported only for Android emulators/i);
  }
});

// The #4993 race, through the real route: the second client's acquisition lands after the launch
// and before the failure, so the composed stop's answer under the claim lock is the one that
// decides, and the answer keeps the launch.
test('a boot whose launch another client claimed after the launch stops nothing', async () => {
  const runs = createLaunchStopRoutedSession();

  const failure = await runBootRoute({
    sessionStore: runs.sessionStore,
    env: runs.env,
    betweenLaunchAndFailure: async () => {
      runs.seedForeignLiveClaim(BOOTED_EMULATOR);
    },
  });

  // The boot's own failure is what the caller hears; the kept launch rides a diagnostic, and the
  // bound host stop never ran.
  expect(failure.message).toBe(BOOT_FAILURE);
  expect(failure.stop).not.toHaveBeenCalled();
  expect(launchStopDiagnostics()).toEqual([
    expect.objectContaining({
      pid: LAUNCH_PID,
      device: 'emulator-5554',
      outcome: 'kept_running',
      reason: 'device-in-use',
    }),
  ]);
});

test('a boot no one else claimed runs its host stop exactly once', async () => {
  const runs = createLaunchStopRoutedSession();

  const failure = await runBootRoute({
    sessionStore: runs.sessionStore,
    env: runs.env,
    betweenLaunchAndFailure: async () => {},
  });

  expect(failure.message).toBe(BOOT_FAILURE);
  // The unowned launch goes with the failure through the host's own stop, once.
  expect(failure.stop).toHaveBeenCalledOnce();
  expect(launchStopDiagnostics()).toEqual([]);
});

test('a real readiness boot failure another client claimed after the launch runs no host stop', async () => {
  const runs = createLaunchStopRoutedSession();

  const { terminate, failure } = await runRealReadinessBoot({
    sessionStore: runs.sessionStore,
    command: 'boot',
    // The second client binds the booting serial and takes its claim between the launch and the
    // probe failure: the real guard answers from the claim it just seeded.
    discoverAfterLaunch: async () => {
      runs.seedForeignLiveClaim(BOOTED_EMULATOR);
      return [BOOTED_EMULATOR];
    },
  });

  expect(failure).toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(terminate).not.toHaveBeenCalled();
  expect(launchStopDiagnostics()).toEqual([
    expect.objectContaining({
      pid: LAUNCH_PID,
      device: 'emulator-5554',
      outcome: 'kept_running',
      reason: 'device-in-use',
    }),
  ]);
});

test('a real readiness boot failure no one else claimed runs its host stop once', async () => {
  const runs = createLaunchStopRoutedSession();

  const { terminate, failure } = await runRealReadinessBoot({
    sessionStore: runs.sessionStore,
    command: 'boot',
    discoverAfterLaunch: async () => [BOOTED_EMULATOR],
  });

  // The boot's own failure stays the reported failure; the unowned launch went with it.
  expect(failure).toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(terminate).toHaveBeenCalledExactlyOnceWith(LAUNCH_PID);
  expect(launchStopDiagnostics()).toEqual([]);
});
