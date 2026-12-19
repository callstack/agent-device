import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  resolveDaemonPaths,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import * as hostProcess from '@agent-device/host-kit/process';

// #2376: under a sandbox that refuses the process-table reads, a client can never prove the
// daemon it launched. These tests drive the real startup wait to its stall verdict with a
// fabricated child and a shaped identity read, and require the failure to name the refusal
// instead of the host-load hint. Readiness itself never loosens: no verdict here claims ready.
vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdDetachedMonitored: vi.fn(),
}));
vi.mock('@agent-device/host-kit/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/retry')>()),
  sleep: vi.fn(),
}));
// A pinned fabricated pid answers the signal-0 probe from this map; afterEach drops the map.
let livenessOverrides: Map<number, boolean> | undefined;
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  return {
    ...actual,
    isProcessAlive: (pid: number) => livenessOverrides?.get(pid) ?? actual.isProcessAlive(pid),
  };
});
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { sleep } from '@agent-device/host-kit/retry';
import { ensureStartedDaemon, resolveClientSettings } from '../daemon-client-lifecycle.ts';

const LAUNCHED_PID = 4_242_424;
const spawn = vi.mocked(runCmdDetachedMonitored);
const pause = vi.mocked(sleep);

afterEach(() => {
  livenessOverrides = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawn.mockReset();
  pause.mockReset();
});

/** Pins `Date.now` to a mutable value: advancing the wait costs no real time. */
function virtualClock(): { value: number } {
  const now = { value: Date.now() };
  vi.spyOn(Date, 'now').mockImplementation(() => now.value);
  return now;
}

function request(paths: DaemonPaths) {
  return {
    session: 'default',
    command: 'devices',
    positionals: [],
    flags: { stateDir: paths.baseDir, daemonTransport: 'http' as const },
  };
}

async function expectStartupFailure(paths: DaemonPaths): Promise<AppError> {
  let thrown: AppError | undefined;
  try {
    const host = captureHostEnvironment(process);
    await ensureStartedDaemon({
      ...resolveClientSettings(request(paths), undefined, host),
      retireIncompatibleContender: true,
    });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    thrown = error;
  }
  assert.ok(thrown, 'expected the startup to reject');
  assert.equal(thrown.message, 'Failed to start daemon');
  assert.equal(thrown.details?.kind, 'daemon_startup_failed');
  return thrown;
}

/**
 * A launched daemon that stays alive and unregistered: the spawn mock reports a fabricated pid,
 * the liveness map keeps it alive, and `birth` is what the host's start-time read answers.
 */
function launchedButUnprovable(birth: string | null): void {
  vi.spyOn(hostProcess, 'readProcessStartTime').mockReturnValue(birth);
  livenessOverrides = new Map([[LAUNCHED_PID, true]]);
  spawn.mockImplementation(() => ({
    pid: LAUNCHED_PID,
    exited: new Promise<never>(() => {}),
  }));
}

/** The first wait wake-up lands past the 60 s stall window, as an unreported startup would. */
function stallOnFirstWakeUp(): { value: number } {
  const now = virtualClock();
  pause.mockImplementation(async () => {
    now.value += 61_000;
  });
  return now;
}

test('a refused identity read fails readiness with the refusal, not the host-load hint', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
  const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-refusal-'));
  fs.mkdirSync(paths.baseDir, { recursive: true });
  launchedButUnprovable(null);
  const availability = vi
    .spyOn(hostProcess, 'readProcessIdentityReadAvailability')
    .mockResolvedValue({
      available: false,
      unavailable: { reason: 'process-identity-read-denied', tool: '/bin/ps', errno: 'EPERM' },
    });
  stallOnFirstWakeUp();
  const signals = vi.spyOn(process, 'kill');
  const failure = await expectStartupFailure(paths);
  assert.equal(failure.details?.reason, 'startup-identity-unavailable');
  assert.deepEqual(failure.details?.identityUnavailable, {
    reason: 'process-identity-read-denied',
    tool: '/bin/ps',
    errno: 'EPERM',
  });
  const hint = String(failure.details?.hint);
  assert.match(hint, /process-identity-read-denied \(EPERM from \/bin\/ps\)/);
  // The refusal replaces the progress diagnosis: no hint may blame host load here.
  assert.doesNotMatch(hint, /overloaded/i);
  // The launch asked the host about the very pid whose birth read answered nothing.
  assert.deepEqual(
    availability.mock.calls.map(([pid]) => pid),
    [LAUNCHED_PID],
  );
  // Fail-closed stays: the unprovable child was never signaled.
  assert.deepEqual(
    signals.mock.calls.filter(([, signal]) => signal !== 0),
    [],
  );
});

test('a stall on a host that answers identity reads keeps the host-load hint', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
  const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-answerable-'));
  fs.mkdirSync(paths.baseDir, { recursive: true });
  launchedButUnprovable(null);
  vi.spyOn(hostProcess, 'readProcessIdentityReadAvailability').mockResolvedValue({
    available: true,
  });
  stallOnFirstWakeUp();
  const failure = await expectStartupFailure(paths);
  assert.equal(failure.details?.reason, 'startup-stalled');
  assert.equal(failure.details?.identityUnavailable, undefined);
  assert.match(String(failure.details?.hint), /overloaded/i);
});

test('a readable birth without a registration still stalls without a refusal claim', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
  const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-readable-birth-'));
  fs.mkdirSync(paths.baseDir, { recursive: true });
  // A real-shaped birth token: the launch knows the child's lifetime, yet no registration
  // arrived, so the stall says nothing about identity reads.
  launchedButUnprovable(`posix:${Date.UTC(2026, 11, 19, 10, 0, 0)}`);
  const availability = vi
    .spyOn(hostProcess, 'readProcessIdentityReadAvailability')
    .mockResolvedValue({ available: true });
  stallOnFirstWakeUp();
  const failure = await expectStartupFailure(paths);
  assert.equal(failure.details?.reason, 'startup-stalled');
  assert.equal(failure.details?.identityUnavailable, undefined);
  assert.match(String(failure.details?.hint), /overloaded/i);
  // The birth was readable, so the launch never asked the host why.
  assert.equal(availability.mock.calls.length, 0);
});