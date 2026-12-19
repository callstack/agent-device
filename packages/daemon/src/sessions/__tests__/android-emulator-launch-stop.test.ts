// #4993: a failed boot settles the emulator it launched only through its composed stop, which
// proves no other session or claim owns the device under the device's claim lock before it runs
// the bound host stop. The race is driven through the real `boot` route with the readiness step
// stood in for: the launch is reported, a second client takes the booting serial after the launch
// and before the failure, and the boot probe then fails — the stop must keep the launch, the host
// stop must not run, and the route must still report its own failure. The integration cases run
// the real Android readiness runtime against the real composed stop over a synthetic host, whose
// emulator ports are the process boundary.
import { beforeEach, expect, test, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as hostProcess from '@agent-device/host-kit/process';
import { acquireProcessLock, inspectProcessLock } from '@agent-device/host-kit/file';
import type { ProcessLockInspection } from '@agent-device/host-kit/file';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import { inertAudioProbeHost } from '@agent-device/host-kit/audio-probe-fixtures';
import {
  bindTestCommandHost,
  createTestHostEnvironment,
  mkdtempForTestSync,
  pinOwnProcessStartTime,
  publishDaemonRegistration,
} from '@agent-device/test-kit';

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  const { selectionFromResolveTargetDevice } =
    await import('../../__tests__/support/device-selection-stub.ts');
  const resolveTargetDevice = vi.fn();
  return {
    ...actual,
    resolveTargetDevice,
    resolveTargetDeviceSelection: vi.fn(selectionFromResolveTargetDevice(resolveTargetDevice)),
  };
});

const { emitDiagnostic } = vi.hoisted(() => ({ emitDiagnostic: vi.fn() }));
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic };
});

import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import {
  handleSessionCommands,
  mockEnsureReadyRuntime,
} from '../../__tests__/support/handlers/session-command-harness.ts';
import { SessionStore } from '../../core/session-store.ts';
import {
  composeAndroidEmulatorLaunchStop,
  type AndroidEmulatorLaunchStopContext,
} from '../android-emulator-launch-stop.ts';
import { canonicalLocalDeviceKey } from '@agent-device/daemon-contracts/device-claims';
import { deviceIdentity } from '@agent-device/kernel/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveTargetDevice } from '@agent-device/device-selection/dispatch-resolve';
import { makeSession } from '../../__tests__/support/session-factories.ts';
import { createAndroidRuntimeModule } from '@agent-device/platform-android';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { AndroidEmulatorTerminateConfirmation } from '@agent-device/contracts/device-readiness-runtime';

pinOwnProcessStartTime(hostProcess);
bindTestCommandHost();

const SESSION = 'failed-boot-session';
const REQUEST_ID = 'failed-boot-request';

/** The pid the host reports for the emulator process the boot launched. */
const LAUNCH_PID = 4112;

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

/** The error the boot probe fails with, which must stay the reported failure. */
const BOOT_FAILURE = 'boot probe failed';

function createRoutedSession() {
  const stateDir = mkdtempForTestSync('agent-device-launch-stop-');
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
    claimsDir: env.AGENT_DEVICE_CLAIMS_DIR!,
    /** The composed stop this session's requests compose. */
    launchStop(overrides: Partial<AndroidEmulatorLaunchStopContext> = {}) {
      return composeAndroidEmulatorLaunchStop({
        sessionStore,
        sessionName: SESSION,
        workspace: process.cwd(),
        deviceShutdownDenied: false,
        ...overrides,
      });
    },
    seedForeignLiveClaim: (device: DeviceInfo) => seedForeignLiveClaim(env, device),
  };
}

/** The bound host stop as a case sees it: the process boundary itself, recorded and steered. */
function hostStop(confirmation: AndroidEmulatorTerminateConfirmation = 'stopped') {
  return vi.fn(async () => confirmation);
}

/**
 * Writes the claim another daemon's session holds for `device`, owned by a live process of its own
 * (this test process's parent), in the claims dir the case's environment selects. This is the
 * second client's acquisition in the #4993 race.
 */
function seedForeignLiveClaim(env: NodeJS.ProcessEnv, device: DeviceInfo): void {
  const deviceKey = canonicalLocalDeviceKey(deviceIdentity(device));
  const stateDir = mkdtempForTestSync('agent-device-launch-stop-foreign-');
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

/** The host-global per-device lock `acquireDeviceClaim` writes a claim under, for `device`. */
function deviceClaimLockPath(claimsDir: string, device: DeviceInfo): string {
  const deviceKey = canonicalLocalDeviceKey(deviceIdentity(device));
  const hash = crypto.createHash('sha256').update(deviceKey).digest('hex');
  return path.join(claimsDir, `${hash}.json.lock`);
}

function stopDiagnostics(): Array<Record<string, unknown>> {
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
  vi.mocked(resolveTargetDevice).mockResolvedValue(STOPPED_AVD);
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
        session: SESSION,
        positionals: [],
        flags: { platform: 'android', device: 'Pixel_9_API_37' },
        meta: { requestId: REQUEST_ID },
      },
      sessionName: SESSION,
      logPath: path.join(params.sessionStore.resolveDaemonStateDir(), 'daemon.log'),
      invoke: async () => ({ ok: true, data: {} }),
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

beforeEach(() => {
  mockEnsureReadyRuntime.mockReset();
  mockEnsureReadyRuntime.mockResolvedValue(undefined);
  emitDiagnostic.mockClear();
});

// The #4993 race, through the real route: the second client's acquisition lands after the launch
// and before the failure, so the composed stop's answer under the claim lock is the one that
// decides, and the answer keeps the launch.
test('a boot whose launch another client claimed after the launch stops nothing', async () => {
  const runs = createRoutedSession();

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
  expect(stopDiagnostics()).toEqual([
    expect.objectContaining({
      pid: LAUNCH_PID,
      device: 'emulator-5554',
      outcome: 'kept_running',
      reason: 'device-in-use',
    }),
  ]);
});

test('a boot no one else claimed runs its host stop exactly once', async () => {
  const runs = createRoutedSession();

  const failure = await runBootRoute({
    sessionStore: runs.sessionStore,
    env: runs.env,
    betweenLaunchAndFailure: async () => {},
  });

  expect(failure.message).toBe(BOOT_FAILURE);
  // The unowned launch goes with the failure through the host's own stop, once.
  expect(failure.stop).toHaveBeenCalledOnce();
  expect(stopDiagnostics()).toEqual([]);
});

// The composed stop's own controls, asked directly: the proof is one bounded ownership check and
// one bound host stop under the existing claim lock.
test('the composed stop runs the host stop only while it holds the device claim lock', async () => {
  const runs = createRoutedSession();
  let lockDuringStop: ProcessLockInspection | undefined;
  let finishStop: () => void = () => undefined;
  const stopHeld = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  const stop = vi.fn(async () => {
    lockDuringStop = inspectProcessLock(deviceClaimLockPath(runs.claimsDir, BOOTED_EMULATOR));
    await stopHeld;
    return 'stopped' as const;
  });

  const settled = runs.launchStop()({ pid: LAUNCH_PID, device: BOOTED_EMULATOR, stop });
  await pollUntilSettled({
    probe: async () => lockDuringStop,
    settled: (inspection) => inspection !== undefined,
    deadline: Deadline.fromTimeoutMs(5_000),
    intervalMs: 10,
  });
  expect(lockDuringStop?.state).toBe('held');
  expect(lockDuringStop?.state === 'held' ? lockDuringStop.owner.pid : undefined).toBe(process.pid);

  finishStop();
  await expect(settled).resolves.toEqual({ outcome: 'stopped' });
  expect(inspectProcessLock(deviceClaimLockPath(runs.claimsDir, BOOTED_EMULATOR)).state).toBe(
    'absent',
  );
});

test('the composed stop keeps a launch another session published under the serial', async () => {
  const runs = createRoutedSession();
  runs.sessionStore.publish(
    'other-holder',
    makeSession('other-holder', { device: BOOTED_EMULATOR }),
  );
  const stop = hostStop();

  await expect(
    runs.launchStop()({ pid: LAUNCH_PID, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  expect(stop).not.toHaveBeenCalled();
});

test('the composed stop keeps a launch while another owner holds the claim lock', async () => {
  const runs = createRoutedSession();
  // The lock is held by a live process of another owner, so the stop cannot make its check
  // safely: it attempts no stop and reports the device as owned.
  const release = await acquireProcessLock({
    lockDirPath: deviceClaimLockPath(runs.claimsDir, BOOTED_EMULATOR),
    owner: { pid: process.ppid, startTime: null, acquiredAtMs: Date.now() },
    timeoutMs: 5_000,
    description: 'test-held device claim lock',
  });
  const stop = hostStop();

  try {
    await expect(
      runs.launchStop()({ pid: LAUNCH_PID, device: BOOTED_EMULATOR, stop }),
    ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  } finally {
    await release();
  }
  expect(stop).not.toHaveBeenCalled();
  expect(stopDiagnostics()).toEqual([
    expect.objectContaining({ outcome: 'kept_running', reason: 'device-in-use' }),
  ]);
});

test('the composed stop keeps a launch whose ownership cannot be answered', async () => {
  const runs = createRoutedSession();
  // The session state the answer reads cannot be read, so nobody could say who owns the emulator.
  const unreadable = {
    findByDevice: () => {
      throw new Error('session state unreadable');
    },
    resolveDaemonStateDir: () => runs.sessionStore.resolveDaemonStateDir(),
    host: runs.sessionStore.host,
  } as unknown as SessionStore;
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: unreadable,
      sessionName: SESSION,
      workspace: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_PID, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'ownership-unanswered' });
  // Nothing is signaled to an emulator nobody could answer for (#4764 rule), and the failure the
  // answer could not be read with rides beside the reason, never inside it.
  expect(stop).not.toHaveBeenCalled();
  expect(stopDiagnostics()).toEqual([
    expect.objectContaining({
      outcome: 'kept_running',
      reason: 'ownership-unanswered',
      error: 'session state unreadable',
    }),
  ]);
});

test('the composed stop keeps a launch under a denied device-shutdown policy', async () => {
  const runs = createRoutedSession();
  const stop = hostStop();

  await expect(
    runs.launchStop({ deviceShutdownDenied: true })({
      pid: LAUNCH_PID,
      device: BOOTED_EMULATOR,
      stop,
    }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'daemon-policy-denied' });
  // A denied policy asks nothing of the host: the bound stop never runs.
  expect(stop).not.toHaveBeenCalled();
});

test('the composed stop reports a refused host stop as unconfirmed', async () => {
  const runs = createRoutedSession();
  const stop = vi.fn(async () => {
    throw new Error('EIO: i/o error, kill');
  });

  await expect(
    runs.launchStop()({ pid: LAUNCH_PID, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'not_confirmed' });
  expect(stop).toHaveBeenCalledOnce();
  expect(stopDiagnostics()).toEqual([expect.objectContaining({ outcome: 'not_confirmed' })]);
});

test('the composed stop reports a host stop that proved nothing as unconfirmed', async () => {
  const runs = createRoutedSession();
  const stop = hostStop('not_confirmed');

  await expect(
    runs.launchStop()({ pid: LAUNCH_PID, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'not_confirmed' });
  expect(stop).toHaveBeenCalledOnce();
  expect(stopDiagnostics()).toEqual([expect.objectContaining({ outcome: 'not_confirmed' })]);
});

// The real Android readiness runtime against the real composed stop, over a synthetic host whose
// emulator ports are the process boundary: the boot probe fails after the launch, and the
// settlement runs the whole seam — readiness delegates, the guard answers from real session and
// claim state, and only an unowned launch reaches the host stop.
async function runRealReadinessBoot(params: {
  runs: ReturnType<typeof createRoutedSession>;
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
        stopUnownedAndroidEmulatorLaunch: params.runs.launchStop(),
      })
      .catch((error: unknown) => error);
    if (!(failure instanceof AppError)) throw new Error('expected the boot to fail');
    return { terminate, failure };
  } finally {
    await binding[Symbol.asyncDispose]();
  }
}

test('a real readiness boot failure another client claimed after the launch runs no host stop', async () => {
  const runs = createRoutedSession();

  const { terminate, failure } = await runRealReadinessBoot({
    runs,
    // The second client binds the booting serial and takes its claim between the launch and the
    // probe failure: the real guard answers from the claim it just seeded.
    discoverAfterLaunch: async () => {
      runs.seedForeignLiveClaim(BOOTED_EMULATOR);
      return [BOOTED_EMULATOR];
    },
  });

  expect(failure).toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(terminate).not.toHaveBeenCalled();
  expect(stopDiagnostics()).toEqual([
    expect.objectContaining({
      pid: LAUNCH_PID,
      device: 'emulator-5554',
      outcome: 'kept_running',
      reason: 'device-in-use',
    }),
  ]);
});

test('a real readiness boot failure no one else claimed runs its host stop once', async () => {
  const runs = createRoutedSession();

  const { terminate, failure } = await runRealReadinessBoot({
    runs,
    discoverAfterLaunch: async () => [BOOTED_EMULATOR],
  });

  // The boot's own failure stays the reported failure; the unowned launch went with it.
  expect(failure).toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(terminate).toHaveBeenCalledExactlyOnceWith(LAUNCH_PID);
  expect(stopDiagnostics()).toEqual([]);
});
