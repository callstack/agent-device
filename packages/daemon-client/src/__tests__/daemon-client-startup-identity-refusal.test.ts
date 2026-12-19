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

// #2376: the real startup wait, a fabricated child, and a shaped birth read. The failure must
// name the refused read and its short action, never host load, a sandbox, or escalation.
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
 * the liveness map keeps it alive, and `birth` is the answer of the launch's own birth read.
 */
function launchedWithBirthRead(
  birth: ReturnType<typeof hostProcess.readProcessStartTimeEvidence>,
): void {
  vi.spyOn(hostProcess, 'readProcessStartTimeEvidence').mockReturnValue(birth);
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

test.each([
  [
    'denied',
    { reason: 'process-identity-read-denied', tool: '/bin/ps', errno: 'EPERM' },
    /process-identity-read-denied \(EPERM from \/bin\/ps\)/,
    /Check that \/bin\/ps can execute for this process, then retry\./,
  ],
  [
    'missing tool',
    { reason: 'process-identity-tool-missing', tool: '/bin/ps', errno: 'ENOENT' },
    /process-identity-tool-missing \(ENOENT from \/bin\/ps\)/,
    /Install or restore the process-table tool, then retry\./,
  ],
] as const)(
  'a %s birth read fails readiness with the refusal and its action, pinned',
  async (_label, unavailable, refusal, action) => {
    vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
    const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-refusal-'));
    fs.mkdirSync(paths.baseDir, { recursive: true });
    launchedWithBirthRead({ startTime: null, unavailable });
    stallOnFirstWakeUp();
    const signals = vi.spyOn(process, 'kill');
    const failure = await expectStartupFailure(paths);
    assert.equal(failure.details?.reason, 'startup-identity-unavailable');
    assert.deepEqual(failure.details?.identityUnavailable, unavailable);
    const hint = String(failure.details?.hint);
    assert.match(hint, refusal);
    assert.match(hint, action);
    // The hint names what happened and the action; it infers no cause and prescribes no bypass.
    assert.doesNotMatch(hint, /overloaded|sandbox|escalat|outside the|bypass|privile/i);
    // One read produced the evidence: nothing launched the process table again to explain it.
    assert.deepEqual(
      vi.mocked(hostProcess.readProcessStartTimeEvidence).mock.calls.map(([pid]) => pid),
      [LAUNCHED_PID],
    );
    // Fail-closed stays: the unprovable child was never signaled.
    assert.deepEqual(
      signals.mock.calls.filter(([, signal]) => signal !== 0),
      [],
    );
  },
);

test('a stall whose birth read ran and named nothing keeps the host-load hint', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
  const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-answerable-'));
  fs.mkdirSync(paths.baseDir, { recursive: true });
  // The read ran and the table named nothing: unknown evidence, disclosed nowhere.
  launchedWithBirthRead({ startTime: null });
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
  launchedWithBirthRead({ startTime: `posix:${Date.UTC(2026, 11, 19, 10, 0, 0)}` });
  stallOnFirstWakeUp();
  const failure = await expectStartupFailure(paths);
  assert.equal(failure.details?.reason, 'startup-stalled');
  assert.equal(failure.details?.identityUnavailable, undefined);
  assert.match(String(failure.details?.hint), /overloaded/i);
});
