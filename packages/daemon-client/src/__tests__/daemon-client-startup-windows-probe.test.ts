import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi } from 'vitest';
import {
  createOwnedReplayStateDir,
  DAEMON_STARTUP_EXIT_CODES,
  launchDaemonProcess,
  stopAndRetireDaemon,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import * as hostProcess from '@agent-device/host-kit/process';
import {
  planRegisteredDaemonLaunches,
  finishRegisteredDaemonFixtures,
} from './registered-daemon-fixture.ts';
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdDetachedMonitored: vi.fn(),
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

const spawn = vi.mocked(runCmdDetachedMonitored);

afterEach(async () => {
  livenessOverrides = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await finishRegisteredDaemonFixtures();
  spawn.mockReset();
});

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
