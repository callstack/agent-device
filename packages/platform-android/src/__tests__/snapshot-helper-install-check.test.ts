// Every launch of helper instrumentation awaits the command's install check: a session start and a
// one-shot run both refuse to start the helper when the check fails, and a failed start makes the
// next launch check again.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import { captureAndroidSnapshotWithHelper } from '../snapshot-helper-capture.ts';
import {
  createAndroidSnapshotHelperInstallCheck,
  ensureAndroidSnapshotHelper,
  isAndroidSnapshotHelperInstallFailure,
} from '../snapshot-helper-install.ts';
import { captureAndroidSnapshotWithHelperSession } from '../snapshot-helper-session.ts';
import {
  acquireAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
} from '../snapshot-helper-session-lifecycle.ts';
import type { AndroidAdbExecutor, AndroidAdbProvider } from '../adb-executor.ts';
import type { AndroidSnapshotHelperInstallResult } from '../snapshot-helper-types.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact,
  createAndroidSnapshotHelperExecutor,
} from './test-utils/android-snapshot-helper.ts';
import {
  createPersistentSnapshotHelperProvider,
  FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import { bindAndroidAdbTestHost } from './test-utils/android-host-test-setup.ts';

bindAndroidAdbTestHost();
beforeEach(resetAndroidSnapshotHelperSessions);
afterEach(resetAndroidSnapshotHelperSessions);

const DEVICE_KEY = 'android:emulator-install-check';

/** The device has no helper and rejects the install, as an adb or OEM policy refusal does. */
function refusedInstallCheck() {
  const rejectingDevice: AndroidAdbExecutor = async (args) =>
    args[0] === 'install'
      ? { exitCode: 1, stdout: '', stderr: 'Failure [INSTALL_FAILED_USER_RESTRICTED]' }
      : { exitCode: 0, stdout: '', stderr: '' };
  return createAndroidSnapshotHelperInstallCheck(
    async () =>
      await ensureAndroidSnapshotHelper({
        adb: rejectingDevice,
        artifact,
        deviceKey: DEVICE_KEY,
      }),
  );
}

function countedCurrentInstallCheck() {
  let runs = 0;
  const check = createAndroidSnapshotHelperInstallCheck(async () => {
    runs += 1;
    return {
      packageName: artifact.manifest.packageName,
      versionCode: artifact.manifest.versionCode,
      installed: false,
      reason: 'current',
    } satisfies AndroidSnapshotHelperInstallResult;
  });
  return { check, runs: () => runs };
}

test('a session start whose install check fails launches no helper', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createPersistentSnapshotHelperProvider({ calls, spawnArgs, processes: [] });

  await assert.rejects(
    captureAndroidSnapshotWithHelperSession(
      { adb: provider.exec, adbProvider: provider, deviceKey: DEVICE_KEY },
      refusedInstallCheck(),
    ),
    isAndroidSnapshotHelperInstallFailure,
  );

  assert.equal(spawnArgs.length, 0);
  assert.equal(
    calls.some((args) => args[0] === 'forward'),
    false,
  );
});

test('a one-shot capture whose install check fails runs no instrumentation', async () => {
  const instrumentations: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = createAndroidSnapshotHelperExecutor({
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    captureXml: () => {
      instrumentations.push(['instrument']);
      return '<hierarchy><node text="captured" /></hierarchy>';
    },
  });

  await assert.rejects(
    captureAndroidSnapshotWithHelper({ adb, deviceKey: DEVICE_KEY }, refusedInstallCheck()),
    isAndroidSnapshotHelperInstallFailure,
  );

  assert.equal(instrumentations.length, 0);
});

test('a failed session start makes the next launch check the install again', async () => {
  const exec: AndroidAdbExecutor = async () => ({ exitCode: 0, stdout: '', stderr: '' });
  const provider = {
    exec,
    spawn: () => {
      // The helper ends before it reports readiness, so the start fails.
      const process = new FakeAndroidProcess();
      setImmediate(() => process.emitExit(1, null));
      return process;
    },
  } as unknown as AndroidAdbProvider;
  const { check, runs } = countedCurrentInstallCheck();

  const acquired = await acquireAndroidSnapshotHelperSession(
    { adb: exec, adbProvider: provider, deviceKey: DEVICE_KEY, commandTimeoutMs: 5_000 },
    check,
  );
  assert.equal(acquired, undefined);
  assert.equal(runs(), 1);

  await check.ensure();
  assert.equal(runs(), 2);
});
