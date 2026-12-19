// #4993: a failed boot settles the emulator it launched only through its composed stop, which
// proves no other session or claim owns the device under the device's claim lock before it
// signals. The race is driven through the real `boot` route with the process boundary mocked by
// the launched-process owner fixture: the route's readiness stand-in reports the launch, a second
// client takes the booting serial after the launch and before the failure, and the boot probe
// then fails — the stop must keep the launch, and the route must still report its own failure.
import { beforeEach, expect, test, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as hostProcess from '@agent-device/host-kit/process';
import { acquireProcessLock, inspectProcessLock } from '@agent-device/host-kit/file';
import type { ProcessLockInspection } from '@agent-device/host-kit/file';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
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

import {
  launchedProcessOwnerAnswers as owner,
  resetLaunchedProcessOwnerAnswers,
} from '../../__tests__/support/launched-process-owner-fixture.ts';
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

pinOwnProcessStartTime(hostProcess);
bindTestCommandHost();

const SESSION = 'failed-boot-session';
const REQUEST_ID = 'failed-boot-request';

/** The identity the host records for the emulator process the boot launched. */
const LAUNCH_IDENTITY = { pid: 4112, startTime: 'launch-start-time' } as const;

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
    /** The composed stop this session's requests compose, with the mocked process boundary. */
    launchStop(overrides: Partial<AndroidEmulatorLaunchStopContext> = {}) {
      return composeAndroidEmulatorLaunchStop({
        sessionStore,
        sessionName: SESSION,
        workspace: process.cwd(),
        deviceShutdownDenied: false,
        launchedProcess: daemonPlatformServicesFixture().launchedDeviceProcess,
        ...overrides,
      });
    },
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
 * launch and the failure, delegates the launch to the route's composed stop exactly where
 * readiness delegates it, and then fails the boot probe.
 */
async function runBootRoute(params: {
  sessionStore: SessionStore;
  env: NodeJS.ProcessEnv;
  /** What happens after the launch and before the probe fails. */
  betweenLaunchAndFailure: () => Promise<void>;
}): Promise<{ message: string }> {
  vi.mocked(resolveTargetDevice).mockResolvedValue(STOPPED_AVD);
  mockEnsureReadyRuntime.mockImplementation(async (input) => {
    await params.betweenLaunchAndFailure();
    // This is where readiness delegates: the boot failed, the serial is resolved, and the only
    // stop left is the route's composed one.
    await input.stopUnownedAndroidEmulatorLaunch?.({
      pid: LAUNCH_IDENTITY.pid,
      device: BOOTED_EMULATOR,
      identity: LAUNCH_IDENTITY,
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
    return { message: response?.ok === false ? response.error.message : '' };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { message: error.message };
  } finally {
    mockEnsureReadyRuntime.mockReset();
  }
}

beforeEach(() => {
  mockEnsureReadyRuntime.mockReset();
  mockEnsureReadyRuntime.mockResolvedValue(undefined);
  emitDiagnostic.mockClear();
  resetLaunchedProcessOwnerAnswers();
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

  // The boot's own failure is what the caller hears; the kept launch rides a diagnostic.
  expect(failure.message).toBe(BOOT_FAILURE);
  expect(owner.stops).toEqual([]);
  expect(stopDiagnostics()).toEqual([
    expect.objectContaining({
      pid: LAUNCH_IDENTITY.pid,
      device: 'emulator-5554',
      outcome: 'kept_running',
      reason: 'device-in-use',
    }),
  ]);
});

test('a boot no one else claimed stops its own launch exactly once', async () => {
  const runs = createRoutedSession();

  const failure = await runBootRoute({
    sessionStore: runs.sessionStore,
    env: runs.env,
    betweenLaunchAndFailure: async () => {},
  });

  expect(failure.message).toBe(BOOT_FAILURE);
  // The unowned launch goes with the failure through the launched-process owner, once, with the
  // identity the host recorded for it.
  expect(owner.stops).toEqual([LAUNCH_IDENTITY]);
  expect(stopDiagnostics()).toEqual([]);
});

// The composed stop's own controls, asked directly: the proof is one bounded ownership check and
// one stop under the existing claim lock.
test('the composed stop signals only while it holds the device claim lock', async () => {
  const runs = createRoutedSession();
  let lockDuringStop: ProcessLockInspection | undefined;
  let finishStop: () => void = () => undefined;
  const stopHeld = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  owner.onStop = async () => {
    // Read from inside the stop: the device's claim lock — the one `acquireDeviceClaim` writes a
    // claim under — names this process, so no owner can be recorded for the device meanwhile.
    lockDuringStop = inspectProcessLock(deviceClaimLockPath(runs.claimsDir, BOOTED_EMULATOR));
    await stopHeld;
  };

  const settled = runs.launchStop()({
    pid: LAUNCH_IDENTITY.pid,
    device: BOOTED_EMULATOR,
    identity: LAUNCH_IDENTITY,
  });
  // Waits for the stop to report what it saw, and releases it right after: no timing assumption.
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
  // Released with the stop: a stop that is over fences no later owner of the device.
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

  await expect(
    runs.launchStop()({
      pid: LAUNCH_IDENTITY.pid,
      device: BOOTED_EMULATOR,
      identity: LAUNCH_IDENTITY,
    }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  expect(owner.stops).toEqual([]);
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

  try {
    await expect(
      runs.launchStop()({
        pid: LAUNCH_IDENTITY.pid,
        device: BOOTED_EMULATOR,
        identity: LAUNCH_IDENTITY,
      }),
    ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  } finally {
    await release();
  }
  expect(owner.stops).toEqual([]);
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

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: unreadable,
      sessionName: SESSION,
      workspace: process.cwd(),
      deviceShutdownDenied: false,
      launchedProcess: daemonPlatformServicesFixture().launchedDeviceProcess,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, identity: LAUNCH_IDENTITY }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'ownership-unanswered' });
  // Nothing is signaled to an emulator nobody could answer for (#4764 rule), and the failure the
  // answer could not be read with rides beside the reason, never inside it.
  expect(owner.stops).toEqual([]);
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

  await expect(
    runs.launchStop({ deviceShutdownDenied: true })({
      pid: LAUNCH_IDENTITY.pid,
      device: BOOTED_EMULATOR,
      identity: LAUNCH_IDENTITY,
    }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'daemon-policy-denied' });
  // A denied policy asks nothing of the host: the process table is never read.
  expect(owner.stops).toEqual([]);
});

test('the composed stop keeps a launch the host could not name', async () => {
  const runs = createRoutedSession();

  await expect(
    runs.launchStop()({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, identity: undefined }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'no-process-identity' });
  // No identity means no signal: a stop with nothing to prove the process against is no stop.
  expect(owner.stops).toEqual([]);
});

test('the composed stop reports a stop that cannot be confirmed', async () => {
  const runs = createRoutedSession();
  owner.stop = 'unconfirmed';

  await expect(
    runs.launchStop()({
      pid: LAUNCH_IDENTITY.pid,
      device: BOOTED_EMULATOR,
      identity: LAUNCH_IDENTITY,
    }),
  ).resolves.toEqual({ outcome: 'not_confirmed' });
  expect(owner.stops).toEqual([LAUNCH_IDENTITY]);
  expect(stopDiagnostics()).toEqual([expect.objectContaining({ outcome: 'not_confirmed' })]);
});

test('the composed stop reports a refused stop as unconfirmed', async () => {
  const runs = createRoutedSession();
  owner.stopError = new Error('EIO: i/o error, kill');

  await expect(
    runs.launchStop()({
      pid: LAUNCH_IDENTITY.pid,
      device: BOOTED_EMULATOR,
      identity: LAUNCH_IDENTITY,
    }),
  ).resolves.toEqual({ outcome: 'not_confirmed' });
  expect(owner.stops).toEqual([LAUNCH_IDENTITY]);
});
