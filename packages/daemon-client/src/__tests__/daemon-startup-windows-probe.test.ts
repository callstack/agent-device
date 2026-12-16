import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  createOwnedReplayStateDir,
  DAEMON_STARTUP_EXIT_CODES,
  launchDaemonProcess,
  stopAndRetireDaemon,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import {
  resolveDaemonPaths,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import { isProcessAlive } from '@agent-device/host-kit/process';
import * as hostProcess from '@agent-device/host-kit/process';
import { readVersion } from '@agent-device/host-kit/version';
import {
  planRegisteredDaemonLaunches,
  finishRegisteredDaemonFixtures,
} from './registered-daemon-fixture.ts';
import { currentDaemonCodeSignature } from './code-signature-fixture.ts';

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
import { sendToDaemon as attach } from '../index.ts';
import { ensureStartedDaemon, resolveClientSettings } from '../daemon-client-lifecycle.ts';

async function sendToDaemon(req: Parameters<typeof attach>[0]) {
  const host = captureHostEnvironment(process);
  await ensureStartedDaemon({
    ...resolveClientSettings(req, undefined, host),
    retireIncompatibleContender: true,
  });
  return await attach(req);
}

const actualRetry = await vi.importActual<typeof import('@agent-device/host-kit/retry')>(
  '@agent-device/host-kit/retry',
);
const spawn = vi.mocked(runCmdDetachedMonitored);
const pause = vi.mocked(sleep);

afterEach(async () => {
  livenessOverrides = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await finishRegisteredDaemonFixtures();
  spawn.mockReset();
  pause.mockReset();
});

function request(paths: DaemonPaths, command = 'devices') {
  return {
    session: 'default',
    command,
    positionals: [],
    flags: { stateDir: paths.baseDir, daemonTransport: 'http' as const },
  };
}

function fields(httpPort: number) {
  return {
    httpPort,
    token: 'secret',
    version: readVersion(),
    codeOrigin: 'checkout' as const,
    codeSignature: currentDaemonCodeSignature(),
  };
}

/** A deferred-publication fixture that never exits on its own; retirement can still stop it. */
function unregisteredDaemonLaunch(paths: DaemonPaths) {
  fs.mkdirSync(paths.baseDir, { recursive: true });
  fs.writeFileSync(path.join(paths.baseDir, 'defer-publication'), 'wait');
  return {
    kind: 'registered' as const,
    paths,
    fields: fields(1),
    fixtureOptions: {},
  };
}

async function expectStartupFailure(pending: Promise<unknown>): Promise<AppError> {
  let thrown: AppError | undefined;
  try {
    await pending;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    thrown = error;
  }
  assert.ok(thrown, 'expected the startup to reject');
  assert.equal(thrown.message, 'Failed to start daemon');
  assert.equal(thrown.details?.kind, 'daemon_startup_failed');
  return thrown;
}

async function realPause(ms = 5) {
  await actualRetry.sleep(ms);
}

/** Pins `Date.now` to a mutable value: advancing the wait costs no real time. */
function virtualClock(): { value: number } {
  const now = { value: Date.now() };
  vi.spyOn(Date, 'now').mockImplementation(() => now.value);
  return now;
}

test('Windows retirement discards a probe result after the monitored child exits', async () => {
  vi.spyOn(hostProcess, 'hostPlatform').mockReturnValue('win32');
  const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-exit-during-birth-'));
  const birth = Promise.withResolvers<hostProcess.HostProcessIdentityFacts>();
  vi.spyOn(hostProcess, 'readProcessIdentityFacts').mockReturnValueOnce(birth.promise);
  const exit = Promise.withResolvers<void>();
  spawn.mockImplementation(
    planRegisteredDaemonLaunches([
      { kind: 'exit', exit: { pid: 998_234, exitCode: 0 }, exitGate: exit.promise },
    ]),
  );
  const launch = launchDaemonProcess({
    paths,
    args: [],
    serverMode: 'http',
    cwd: paths.baseDir,
    env: {},
  });
  const retirement = launch.readRetirementIdentity();
  exit.resolve();
  await launch.exited;
  birth.resolve({ startTime: 'late-birth', command: null, zombie: false });
  assert.deepEqual(await retirement, { pid: launch.pid, startTime: null });
});

test('Windows private retirement keeps birth evidence collected before an unpublished child exits', async () => {
  vi.spyOn(hostProcess, 'hostPlatform').mockReturnValue('win32');
  const ownedStateDir = createOwnedReplayStateDir();
  const { paths } = ownedStateDir;
  const pid = 998_235;
  livenessOverrides = new Map([[pid, false]]);
  const birth = Promise.withResolvers<hostProcess.HostProcessIdentityFacts>();
  vi.spyOn(hostProcess, 'readProcessIdentityFacts').mockReturnValueOnce(birth.promise);
  const exit = Promise.withResolvers<void>();
  spawn.mockImplementation(
    planRegisteredDaemonLaunches([
      {
        kind: 'exit',
        exit: { pid, exitCode: DAEMON_STARTUP_EXIT_CODES.listenDenied },
        exitGate: exit.promise,
      },
    ]),
  );
  try {
    const launch = launchDaemonProcess({
      paths,
      args: [],
      serverMode: 'http',
      cwd: paths.baseDir,
      env: {},
      ownedStateDir,
    });
    birth.resolve({ startTime: 'verified-birth', command: null, zombie: false });
    await birth.promise;
    exit.resolve();
    await launch.exited;
    assert.equal(fs.existsSync(paths.infoPath), false);
    const cleanup = await stopAndRetireDaemon({
      paths,
      observed: { pid, startTime: null, ownership: 'detached' },
      mode: 'graceful',
      ownedStateDir,
    });
    assert.equal(cleanup.status, 'retired');
    assert.equal(cleanup.removedStateDir, true);
    assert.equal(fs.existsSync(paths.baseDir), false);
  } finally {
    exit.resolve();
    fs.rmSync(paths.baseDir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'POSIX retires an unregistered child when spawn exhausts the startup budget',
  async () => {
    vi.stubEnv('AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS', '5000');
    const now = virtualClock();
    const paths = resolveDaemonPaths(mkdtempForTestSync('daemon-start-expired-spawn-'));
    let child: ReturnType<typeof runCmdDetachedMonitored> | undefined;
    spawn.mockImplementation(
      planRegisteredDaemonLaunches([
        {
          ...unregisteredDaemonLaunch(paths),
          observe(launched) {
            child = launched;
            now.value += 5_001;
          },
        },
      ]),
    );
    pause.mockImplementation(async (ms) => {
      now.value += Number(ms);
      await realPause();
    });
    const failure = await expectStartupFailure(sendToDaemon(request(paths)));
    assert.equal(failure.details?.reason, 'startup-ceiling');
    assert.equal(spawn.mock.calls.length, 1);
    assert.equal(fs.existsSync(paths.infoPath), false);
    assert.ok(child && !isProcessAlive(child.pid), 'the verified child lifetime must be retired');
    await child.exited;
  },
);
