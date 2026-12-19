import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi } from 'vitest';
import {
  resolveDaemonPaths,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import * as hostProcess from '@agent-device/host-kit/process';

// #2376: the real startup wait, a fabricated child, and a birth read pinned at the production seam.
// The failure must name the unavailable read and its short action, never host load, a sandbox, or
// escalation, and no signal may reach any process.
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

/** An ordinary errno fixture at the production read seam, with no error-class import. */
function errnoError(code: string): Error {
  return Object.assign(new Error(`spawn refused with ${code}`), { code });
}

type BirthRead = { startTime: null; errno?: string } | { startTime: string };

/**
 * A launched daemon that stays alive and unregistered: the spawn mock reports a fabricated pid and
 * the liveness map keeps it alive. `birth` is the answer of the launch's own birth read at the
 * production seam; an `errno` is the failure its own failed read meets, through the observer.
 */
function launchedWithBirthRead(birth: BirthRead): void {
  vi.spyOn(hostProcess, 'readProcessStartTime').mockImplementation((_pid, onUnavailable) => {
    if (birth.startTime === null && birth.errno !== undefined)
      onUnavailable?.({ error: errnoError(birth.errno), tool: '/bin/ps' });
    return birth.startTime;
  });
  livenessOverrides = new Map([[LAUNCHED_PID, true]]);
  spawn.mockImplementation(() => ({
    pid: LAUNCHED_PID,
    exited: new Promise<never>(() => {}),
  }));
}

/** Pins `Date.now` to a mutable value: advancing the wait costs no real time. */
function virtualClock(): { value: number } {
  const now = { value: Date.now() };
  vi.spyOn(Date, 'now').mockImplementation(() => now.value);
  return now;
}

/** The first wait wake-up lands past the 60 s stall window, as an unreported startup would. */
function stallOnFirstWakeUp(): { value: number } {
  const now = virtualClock();
  pause.mockImplementation(async () => {
    now.value += 61_000;
  });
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

/** The startup rejection, judged by its shape: no error-class import joins this file's graph. */
async function expectStartupFailure(
  paths: DaemonPaths,
): Promise<{ message: string; details?: Record<string, unknown> }> {
  let thrown: unknown;
  try {
    const host = captureHostEnvironment(process);
    await ensureStartedDaemon({
      ...resolveClientSettings(request(paths), undefined, host),
      retireIncompatibleContender: true,
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, 'expected the startup to reject');
  assert.equal(thrown.message, 'Failed to start daemon');
  const details = (thrown as { details?: Record<string, unknown> }).details;
  assert.equal(details?.kind, 'daemon_startup_failed');
  return thrown as { message: string; details?: Record<string, unknown> };
}

test.each([
  [
    'denied',
    { startTime: null, errno: 'EPERM' },
    { reason: 'process-identity-read-denied', tool: '/bin/ps', errno: 'EPERM' },
    /process-identity-read-denied \(EPERM from \/bin\/ps\)/,
    /Check that \/bin\/ps can execute for this process, then retry\./,
  ],
  [
    'missing tool',
    { startTime: null, errno: 'ENOENT' },
    { reason: 'process-identity-tool-missing', tool: '/bin/ps', errno: 'ENOENT' },
    /process-identity-tool-missing \(ENOENT from \/bin\/ps\)/,
    /Install or restore the process-table tool, then retry\./,
  ],
] as const)(
  'a %s birth read fails readiness with the refusal and its action, pinned',
  async (_label, birth, unavailable, refusal, action) => {
    vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
    const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-refusal-'));
    fs.mkdirSync(paths.baseDir, { recursive: true });
    launchedWithBirthRead(birth);
    stallOnFirstWakeUp();
    // Stubbed before the run: a signal here is recorded, never sent.
    const signals = vi.spyOn(process, 'kill').mockImplementation(() => true);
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
      vi.mocked(hostProcess.readProcessStartTime).mock.calls.map(([pid]) => pid),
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
  vi.spyOn(process, 'kill').mockImplementation(() => true);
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
  vi.spyOn(process, 'kill').mockImplementation(() => true);
  const failure = await expectStartupFailure(paths);
  assert.equal(failure.details?.reason, 'startup-stalled');
  assert.equal(failure.details?.identityUnavailable, undefined);
  assert.match(String(failure.details?.hint), /overloaded/i);
});
