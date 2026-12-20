import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { isProcessAlive } from '@agent-device/host-kit/process';
import * as hostProcess from '@agent-device/host-kit/process';
import {
  createOwnedReplayStateDir,
  stopAndRetireDaemon,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import {
  fields,
  finishPrivateTestDaemons,
  launchDaemonProcess,
  observedOf,
  replaceInfo,
  waitForFixtureFile,
} from './daemon-registration-owner.fixtures.ts';
import { registeredDaemonFixtureArgs } from './test-utils/registered-daemon-fixture.ts';

/** The runner's real platform, read at collection time: this case simulates the POSIX synchronous birth read, which Windows replaces with the async facts probe. */
const RUNNER_PLATFORM = process.platform;

test.skipIf(RUNNER_PLATFORM === 'win32')(
  'an owned startup whose birth read was refused reports the refusal when stop cannot prove it',
  async () => {
    const ownedStateDir = createOwnedReplayStateDir();
    const paths = ownedStateDir.paths;
    // The birth read answers denied with its errno: the stop that cannot prove the lifetime names
    // that refusal instead of only reporting that the ownership is unproven.
    const birthProbe = vi
      .spyOn(hostProcess, 'readProcessStartTime')
      .mockImplementationOnce((_pid, onRefusal) => {
        onRefusal?.({
          reason: 'process-identity-read-denied',
          tool: '/bin/ps',
          errno: 'EPERM',
        });
        return null;
      });
    const launch = launchDaemonProcess({
      paths,
      args: registeredDaemonFixtureArgs(paths, fields),
      serverMode: 'socket',
      ownedStateDir,
    });
    birthProbe.mockRestore();
    let actualStartTime: string | null = null;
    try {
      await waitForFixtureFile(paths.infoPath);
      actualStartTime = hostProcess.readProcessStartTime(launch.pid);
      assert.ok(actualStartTime);
      assert.equal(launch.startTime, undefined);
      replaceInfo(paths, launch.pid);
      const result = await stopAndRetireDaemon({
        paths,
        observed: observedOf({ pid: launch.pid, startTime: null }),
        mode: 'force',
        ownedStateDir,
        startupJoinTimeoutMs: 0,
      });
      assert.equal(result.status, 'retained', JSON.stringify(result));
      if (result.status !== 'retained') assert.fail('unproven live startup unexpectedly retired');
      assert.equal(result.reason, 'ownership-unproven');
      assert.equal(result.error?.details?.reason, 'daemon_private_startup_unowned');
      assert.deepEqual(result.error?.details?.identityUnavailable, {
        reason: 'process-identity-read-denied',
        tool: '/bin/ps',
        errno: 'EPERM',
      });
      assert.equal(isProcessAlive(launch.pid), true);
    } finally {
      vi.restoreAllMocks();
      await finishPrivateTestDaemons(paths, {
        ...launch,
        startTime: actualStartTime ?? hostProcess.readProcessStartTime(launch.pid) ?? undefined,
      });
    }
  },
);
