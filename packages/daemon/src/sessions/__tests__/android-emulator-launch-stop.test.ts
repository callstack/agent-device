// #5745: the composed launch stop's ownership answer, asked directly of the composite with a real
// session store — no routes, no boot harness, and no kernel errors: every case here is one claim
// file and the bound host stop. Two answers decide a claim under the request's session name. An
// `open` command's acquisition adopts its own session's claim by session, workspace, claim kind,
// and daemon — it never reads the claim's ownership. A non-open command's acquisition covers the
// claim by the caller's canonical workspace root, and a caller without a workspace of its own
// (SDK requests) covers what its own session claims, exactly as the acquisition path does
// (resources/device/device-claim-admission.ts). A claim that proves neither stays another owner's.
import { beforeEach, expect, test, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as hostProcess from '@agent-device/host-kit/process';
import { inspectProcessLock } from '@agent-device/host-kit/file';
import type { ProcessLockInspection } from '@agent-device/host-kit/file';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import {
  bindTestCommandHost,
  mkdtempForTestSync,
  pinOwnProcessStartTime,
} from '@agent-device/test-kit';

const { emitDiagnostic } = vi.hoisted(() => ({ emitDiagnostic: vi.fn() }));
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic };
});

import { SessionStore } from '../../core/session-store.ts';
import { composeAndroidEmulatorLaunchStop } from '../android-emulator-launch-stop.ts';
import { canonicalLocalDeviceKey } from '@agent-device/daemon-contracts/device-claims';
import { deviceIdentity } from '@agent-device/kernel/device';
import type { DeviceInfo } from '@agent-device/kernel/device';

pinOwnProcessStartTime(hostProcess);
bindTestCommandHost();

const SESSION = 'launch-stop-ownership-session';

/** The identity readiness reports for the emulator process the request launched. */
const LAUNCH_IDENTITY = { pid: 4112, startTime: 'launch-start-time' } as const;

/** The emulator the stop asks about, addressed by its serial. */
const BOOTED_EMULATOR: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel_9_API_37',
  kind: 'emulator',
  booted: true,
};

function createRoutedSession() {
  const stateDir = mkdtempForTestSync('agent-device-launch-stop-ownership-');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_DEVICE_CLAIMS_DIR: path.join(stateDir, 'claims'),
  };
  const sessionStore = new SessionStore(path.join(stateDir, 'sessions'), {
    env,
    cwd: process.cwd(),
  });
  return {
    claimsDir: env.AGENT_DEVICE_CLAIMS_DIR!,
    sessionStore,
  };
}

function writeClaimFile(
  claimsDir: string,
  device: DeviceInfo,
  claim: Record<string, unknown>,
): void {
  const deviceKey = canonicalLocalDeviceKey(deviceIdentity(device));
  fs.mkdirSync(claimsDir, { recursive: true });
  fs.writeFileSync(
    path.join(claimsDir, `${crypto.createHash('sha256').update(deviceKey).digest('hex')}.json`),
    JSON.stringify({ schemaVersion: 3, deviceKey, ...claim }),
  );
}

/**
 * A claim whose recorded owner process no longer runs. With `retainedResources`, the owner's
 * session directory holds an unreadable durable-resource manifest, so the claim's recovery is
 * retained: acquisition refuses the device, and the launch stop must read it as held.
 */
function seedDeadOwnerClaim(
  runs: ReturnType<typeof createRoutedSession>,
  device: DeviceInfo,
  options: { retainedResources?: boolean } = {},
): void {
  const ownerStateDir = mkdtempForTestSync('agent-device-launch-stop-dead-owner-');
  const session = 'dead-owner-session';
  if (options.retainedResources === true) {
    const sessionDir = path.join(ownerStateDir, 'sessions', session);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'perf-capture.resource.json'), 'not a manifest');
  }
  writeClaimFile(runs.claimsDir, device, {
    device: { ...deviceIdentity(device), name: device.name },
    session,
    workspace: '/workspaces/dead-owner',
    stateDir: ownerStateDir,
    ownerPid: 4194303,
    ownerStartTime: null,
    ownerToken: 'dead-owner-token',
    createdAtMs: 1,
    updatedAtMs: Date.now(),
    claimOwnerKind: 'open-session',
  });
}

/**
 * An open-session claim this daemon's own test process holds under `session`, recorded from this
 * request's workspace — the claim a session's own command would carry.
 */
function seedOwnLiveClaim(
  runs: ReturnType<typeof createRoutedSession>,
  device: DeviceInfo,
  session: string,
): void {
  const owner = hostProcess.readCurrentOwnerIdentity();
  writeClaimFile(runs.claimsDir, device, {
    device: { ...deviceIdentity(device), name: device.name },
    session,
    workspace: process.cwd(),
    stateDir: runs.sessionStore.resolveDaemonStateDir(),
    ownerPid: owner.pid,
    ownerStartTime: owner.startTime,
    ownerToken: 'own-token',
    createdAtMs: 1,
    updatedAtMs: Date.now(),
    claimOwnerKind: 'open-session',
  });
}

/** The bound host stop as a case sees it: the process boundary itself, recorded and steered. */
function hostStop(confirmation: 'stopped' | 'not_confirmed' = 'stopped') {
  return vi.fn(async () => confirmation);
}

function launchStopDiagnostics(): Array<Record<string, unknown>> {
  return emitDiagnostic.mock.calls
    .map(([diagnostic]) => diagnostic as { phase?: string; data?: Record<string, unknown> })
    .filter((diagnostic) => diagnostic?.phase === 'android_emulator_launch_stop')
    .map((diagnostic) => diagnostic.data as Record<string, unknown>);
}

/** The host-global per-device lock `acquireDeviceClaim` writes a claim under, for `device`. */
function deviceClaimLockPath(claimsDir: string, device: DeviceInfo): string {
  const deviceKey = canonicalLocalDeviceKey(deviceIdentity(device));
  const hash = crypto.createHash('sha256').update(deviceKey).digest('hex');
  return path.join(claimsDir, `${hash}.json.lock`);
}

beforeEach(() => {
  emitDiagnostic.mockClear();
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

  const settled = composeAndroidEmulatorLaunchStop({
    sessionStore: runs.sessionStore,
    sessionName: SESSION,
    workspace: process.cwd(),
    command: 'open',
    callerCwd: process.cwd(),
    deviceShutdownDenied: false,
  })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop });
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

test('the composed stop keeps a launch whose ownership cannot be answered', async () => {
  const runs = createRoutedSession();
  // The session state the answer reads cannot be read, so nobody could say who owns the emulator.
  const unreadable = {
    findDeviceConflictHolder: () => {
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
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'ownership-unanswered' });
  // Nothing is signaled to an emulator nobody could answer for (#4764 rule), and the failure the
  // answer could not be read with rides beside the reason, never inside it.
  expect(stop).not.toHaveBeenCalled();
  expect(launchStopDiagnostics()).toEqual([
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
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: true,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'daemon-policy-denied' });
  // A denied policy asks nothing of the host: the bound stop never runs.
  expect(stop).not.toHaveBeenCalled();
});

test('the composed stop reports a refused host stop as unconfirmed with its reason', async () => {
  const runs = createRoutedSession();
  const stop = vi.fn(async () => {
    throw new Error('EIO: i/o error, kill');
  });

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'not_confirmed' });
  expect(stop).toHaveBeenCalledOnce();
  // The diagnostic records why the stop failed, beside the verdict.
  expect(launchStopDiagnostics()).toEqual([
    expect.objectContaining({ outcome: 'not_confirmed', error: 'EIO: i/o error, kill' }),
  ]);
});

test('the composed stop reports a host stop that proved nothing as unconfirmed', async () => {
  const runs = createRoutedSession();
  const stop = hostStop('not_confirmed');

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'not_confirmed' });
  expect(stop).toHaveBeenCalledOnce();
  expect(launchStopDiagnostics()).toEqual([expect.objectContaining({ outcome: 'not_confirmed' })]);
});

// Claim settlement mirrors the acquisition path's own decision: a claim whose recovery is
// retained refuses exactly as acquisition refuses it, and one its owner can no longer settle is
// free for this request's launch.
test('the composed stop keeps a launch whose owner can no longer release it but whose resources are unsettled', async () => {
  const runs = createRoutedSession();
  seedDeadOwnerClaim(runs, BOOTED_EMULATOR, { retainedResources: true });
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  expect(stop).not.toHaveBeenCalled();
});

test('the composed stop stops a launch whose claim its owner can no longer settle', async () => {
  const runs = createRoutedSession();
  // The recorded owner is gone and its session holds no durable resource, so acquisition would
  // reclaim the claim: the device is free and this request's launch is its own to stop.
  seedDeadOwnerClaim(runs, BOOTED_EMULATOR);
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'stopped' });
  expect(stop).toHaveBeenCalledOnce();
});

// A claim under this request's session name settles two ways, and only the answers below tell them
// apart. An `open` route's acquisition adopts its session's claim by session, workspace, claim
// kind, and daemon; a non-open route covers it by the caller's canonical workspace root, and a
// caller without a workspace of its own covers what its own session claims. A claim from another
// workspace, or a foreign session's, proves neither and stays another owner's.
test('an open route stops its launch that its own session already claims', async () => {
  const runs = createRoutedSession();
  seedOwnLiveClaim(runs, BOOTED_EMULATOR, SESSION);
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'open',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'stopped' });
  expect(stop).toHaveBeenCalledOnce();
});

test('a non-open route stops its own launch that its own session live claim holds', async () => {
  const runs = createRoutedSession();
  // The session's live claim on the booting serial, recorded from this request's workspace: the
  // caller's canonical workspace root proves it the request's own, so the stop runs (#5745).
  seedOwnLiveClaim(runs, BOOTED_EMULATOR, SESSION);
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'install',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'stopped' });
  expect(stop).toHaveBeenCalledOnce();
});

test('a non-open route covers its own session claim when the caller carries no workspace', async () => {
  const runs = createRoutedSession();
  // An SDK request without a cwd of its own: acquisition covers exactly what its own session
  // claims, so the stop runs on the session's live claim — the acquisition path's own answer
  // (resources/device/device-claim-admission.ts), which this mirrors.
  seedOwnLiveClaim(runs, BOOTED_EMULATOR, SESSION);
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'install',
      callerCwd: undefined,
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'stopped' });
  expect(stop).toHaveBeenCalledOnce();
});

test('a non-open route keeps its launch when the claim comes from another workspace', async () => {
  const runs = createRoutedSession();
  // The same session name, recorded from another workspace: the caller's workspace root does not
  // prove it, so it stays another owner's and the stop keeps the launch.
  seedOwnLiveClaim(runs, BOOTED_EMULATOR, SESSION);
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'install',
      callerCwd: '/workspaces/another',
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  expect(stop).not.toHaveBeenCalled();
});

test('a non-open route keeps its launch a foreign session holds', async () => {
  const runs = createRoutedSession();
  seedOwnLiveClaim(runs, BOOTED_EMULATOR, 'foreign-session');
  const stop = hostStop();

  await expect(
    composeAndroidEmulatorLaunchStop({
      sessionStore: runs.sessionStore,
      sessionName: SESSION,
      workspace: process.cwd(),
      command: 'install',
      callerCwd: process.cwd(),
      deviceShutdownDenied: false,
    })({ pid: LAUNCH_IDENTITY.pid, device: BOOTED_EMULATOR, stop }),
  ).resolves.toEqual({ outcome: 'kept_running', reason: 'device-in-use' });
  expect(stop).not.toHaveBeenCalled();
});
