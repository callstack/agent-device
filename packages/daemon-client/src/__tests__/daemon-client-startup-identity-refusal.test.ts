import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi, type Mock } from 'vitest';
import {
  resolveDaemonPaths,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import * as hostProcess from '@agent-device/host-kit/process';
import type { ProcessIdentityReadUnavailable } from '@agent-device/host-kit/process';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdDetachedMonitored: vi.fn(),
}));
vi.mock('@agent-device/host-kit/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/retry')>()),
  sleep: vi.fn(),
}));
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { sleep } from '@agent-device/host-kit/retry';
import { ensureStartedDaemon, resolveClientSettings } from '../daemon-client-lifecycle.ts';
import { rejectionOf } from './rejection-capture.ts';

const LAUNCHED_PID = 4_242_424;
const spawn = vi.mocked(runCmdDetachedMonitored);
const pause = vi.mocked(sleep);
const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawn.mockReset();
  pause.mockReset();
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

type BirthRead = { startTime: null; errno?: string } | { startTime: string };

/** The typed refusal a mocked birth read reports for the errno the host answered with. */
function typedRefusal(errno: string): ProcessIdentityReadUnavailable {
  return errno === 'ENOENT'
    ? { reason: 'process-identity-tool-missing', tool: '/bin/ps', errno }
    : { reason: 'process-identity-read-denied', tool: '/bin/ps', errno };
}

function launchedWithBirthRead(birth: BirthRead): void {
  vi.spyOn(hostProcess, 'readProcessStartTime').mockImplementation((_pid, onRefusal) => {
    if (birth.startTime === null && birth.errno !== undefined)
      onRefusal?.(typedRefusal(birth.errno));
    return birth.startTime;
  });
  spawn.mockImplementation(() => ({
    pid: LAUNCHED_PID,
    exited: new Promise<never>(() => {}),
  }));
}

/** A virtual clock whose first wait wake-up lands past the 60 s stall window, as an unreported startup would. */
function stallOnFirstWakeUp(): void {
  const now = { value: Date.now() };
  vi.spyOn(Date, 'now').mockImplementation(() => now.value);
  pause.mockImplementation(async () => {
    now.value += 61_000;
  });
}

function startupWith(birth: BirthRead): { paths: DaemonPaths; signals: Mock } {
  // The simulated failure is the POSIX synchronous birth read: Windows resolves its birth
  // through the async facts probe, which this mock does not feed.
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'linux' });
  vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '120000');
  const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-identity-'));
  fs.mkdirSync(paths.baseDir, { recursive: true });
  launchedWithBirthRead(birth);
  stallOnFirstWakeUp();
  return { paths, signals: vi.spyOn(process, 'kill').mockImplementation(() => true) };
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
async function expectStartupFailure(paths: DaemonPaths) {
  const failure = await rejectionOf(
    ensureStartedDaemon({
      ...resolveClientSettings(request(paths), undefined, captureHostEnvironment(process)),
      retireIncompatibleContender: true,
    }),
  );
  assert.equal(failure.message, 'Failed to start daemon');
  assert.equal(failure.details?.kind, 'daemon_startup_failed');
  return failure;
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
  'a %s birth read fails readiness at once with the refusal and its action, pinned',
  async (_label, birth, unavailable, refusal, action) => {
    const { paths, signals } = startupWith(birth);
    const failure = await expectStartupFailure(paths);
    assert.equal(failure.details?.reason, 'startup-identity-unavailable');
    assert.deepEqual(failure.details?.identityUnavailable, unavailable);
    const hint = String(failure.details?.hint);
    assert.match(hint, refusal);
    assert.match(hint, action);
    if (process.platform === 'darwin') assert.match(hint, /@agent-device\/darwin-identity plugin/);
    else assert.doesNotMatch(hint, /darwin-identity/);
    assert.doesNotMatch(hint, /overloaded|sandbox|escalat|outside the|bypass|privile/i);
    // At once: the startup wait loop never runs, so the stall clock is never armed.
    assert.deepEqual(pause.mock.calls, []);
    assert.deepEqual(
      vi.mocked(hostProcess.readProcessStartTime).mock.calls.map(([pid]) => pid),
      [LAUNCHED_PID],
    );
    // No unsafe retirement: the launch is left alive and unsignaled — its identity is exactly
    // what the host refuses to reveal.
    const signaled = signals.mock.calls.filter(([, signal]) => signal !== 0);
    assert.deepEqual(signaled, []);
  },
);

test.each([
  ['the read ran and named nothing', { startTime: null }],
  ['a readable birth never registered', { startTime: `posix:${Date.UTC(2026, 11, 19, 10, 0, 0)}` }],
] as const)('a stall where %s keeps the host-load hint', async (_label, birth) => {
  const { paths } = startupWith(birth);
  const failure = await expectStartupFailure(paths);
  assert.equal(failure.details?.reason, 'startup-stalled');
  assert.equal(failure.details?.identityUnavailable, undefined);
  assert.match(String(failure.details?.hint), /overloaded/i);
});
