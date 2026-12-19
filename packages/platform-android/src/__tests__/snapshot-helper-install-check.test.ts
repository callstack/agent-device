// Every launch of helper instrumentation awaits the command's install check: a session start and a
// one-shot run both refuse to start the helper when the check fails, and a failed start makes the
// next launch check again.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';

vi.mock('../adb.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adb.ts')>();
  return { ...actual, sleep: vi.fn(async () => {}) };
});

import type { DeviceInfo } from '@agent-device/kernel/device';
import { snapshotAndroid } from '../snapshot.ts';
import { captureAndroidSnapshotWithHelper } from '../snapshot-helper-capture.ts';
import {
  createAndroidHelperInstallStep,
  createAndroidSnapshotHelperInstallCheck,
  ensureAndroidSnapshotHelper,
  resetAndroidSnapshotHelperInstallCache,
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
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';
import {
  androidSystemWindowOnlyXml,
  createPersistentSnapshotHelperProvider,
  FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import { bindAndroidAdbTestHost } from './test-utils/android-host-test-setup.ts';

bindAndroidAdbTestHost();
beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(resetAndroidSnapshotHelperSessions);

const DEVICE_KEY = 'android:emulator-install-check';

/** The typed detail the install step sets on every failure of the helper install. */
function isInstallFailure(error: unknown): boolean {
  return (
    (error as { details?: Record<string, unknown> } | undefined)?.details
      ?.androidSnapshotHelperInstallFailure === true
  );
}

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
    isInstallFailure,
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
    isInstallFailure,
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

test('a different build installed between preparation and launch invalidates the first check', async () => {
  const newer = {
    ...artifact,
    manifest: { ...artifact.manifest, versionCode: artifact.manifest.versionCode + 1 },
  };
  const provider = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs: [],
    processes: [],
  });
  const exec = provider.exec;
  let installed = artifact;
  provider.exec = async (args, options) => {
    if (args[0] === 'install' || args[0] === 'uninstall') {
      if (args[0] === 'install') installed = installed === artifact ? newer : artifact;
      return { exitCode: 0, stdout: 'Success', stderr: '' };
    }
    return trustedInstalledSnapshotHelperResult(args, installed) ?? (await exec(args, options));
  };
  const route = { adb: provider.exec, adbProvider: provider, deviceKey: DEVICE_KEY };
  const step = (build: typeof artifact) =>
    createAndroidHelperInstallStep({
      ...route,
      artifact: build,
      command: 'snapshot',
      installPolicy: 'missing-or-outdated',
    });
  const first = step(artifact);
  await first.prepare();
  await step(newer).prepare();
  assert.equal(installed, newer);
  assert.ok(await captureAndroidSnapshotWithHelperSession(route, first));
  assert.equal(installed, artifact);
});

test('a capture that installs the helper keeps that session across a content re-capture', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-install-recapture',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const spawnArgs: (readonly string[])[] = [];
  const installs: (readonly string[])[] = [];
  let helperInstalled = false;
  const persistent = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs,
    processes: [],
    // The first capture sees only system windows, so the capture tries again on the same helper.
    sessionXml: (_sessionIndex, captureCount) =>
      captureCount === 1
        ? androidSystemWindowOnlyXml()
        : '<hierarchy><node package="com.example" text="ready" bounds="[0,0][10,10]" /></hierarchy>',
  });
  const provider: AndroidAdbProvider = {
    ...persistent,
    // The device starts without the helper; the first install check installs it.
    exec: async (args, options) => {
      const command = args.join(' ');
      if (args[0] === 'install') {
        installs.push(args);
        helperInstalled = true;
        return { exitCode: 0, stdout: 'Success', stderr: '' };
      }
      if (!helperInstalled && command.includes(artifact.manifest.packageName)) {
        if (command.includes('dumpsys package')) return { exitCode: 0, stdout: '', stderr: '' };
        if (command.includes('pm path')) return { exitCode: 1, stdout: '', stderr: '' };
      }
      return await persistent.exec(args, options);
    },
  };

  const result = await snapshotAndroid(device, {
    helperAdb: provider,
    helperArtifact: artifact,
    helperSessionScope: 'daemon-session',
  });

  assert.equal(installs.length, 1);
  // The install stopped nothing the re-capture needed: one helper served both captures.
  assert.equal(spawnArgs.length, 1);
  assert.equal(result.androidSnapshot.helperSessionReused, true);
  // The capture that answered met the helper the first attempt installed.
  assert.equal(result.androidSnapshot.installReason, 'current');
});
