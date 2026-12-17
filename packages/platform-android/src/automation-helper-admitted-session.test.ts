// Counts the helper install check (`pm path`) for commands served by a live helper session. A
// session started right after a checked install runs the verified artifact, so the commands it
// serves skip the check; every command that may launch instrumentation keeps it.
import { afterEach, beforeEach, expect, test } from 'vitest';
import './__tests__/test-utils/android-host-test-setup.ts';
import { withAndroidAdbProvider, type AndroidAdbProvider } from './adb-executor.ts';
import { runAndroidAutomationHelper } from './automation-helper.ts';
import { pressAndroid } from './input-actions.ts';
import { captureAndroidUiHierarchy } from './snapshot.ts';
import { captureAndroidSnapshotWithHelperSession } from './snapshot-helper-session.ts';
import { resetAndroidSnapshotHelperInstallCache } from './snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from './snapshot-helper-session-lifecycle.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from './snapshot-helper-retirement.ts';
import { createPersistentSnapshotHelperProvider } from './__tests__/snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact } from './__tests__/test-utils/android-snapshot-helper.ts';
import { ANDROID_EMULATOR as device } from './__tests__/test-utils/device-fixtures.ts';

const PM_PATH = `shell pm path ${artifact.manifest.packageName}`;

beforeEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

function createDevice() {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const requests: string[] = [];
  const persistent = createPersistentSnapshotHelperProvider({
    calls,
    spawnArgs,
    processes: [],
    sessionRequests: requests,
    sessionCommands: ['input', 'focus', 'snapshot-immediate'],
    sessionCommand: (command) =>
      command.startsWith('focus ') ? { focusedPackage: 'com.example', windowType: '1' } : undefined,
    sessionInput: () => {},
  });
  const provider: AndroidAdbProvider = { ...persistent, snapshotHelperArtifact: artifact };
  return {
    provider,
    calls,
    spawnArgs,
    requests,
    run: async <T>(task: () => Promise<T>): Promise<T> =>
      await withAndroidAdbProvider(provider, { serial: device.id }, task),
    pmPathReads: () => calls.filter((args) => args.join(' ') === PM_PATH).length,
    instrumentLaunches: () =>
      spawnArgs.length + calls.filter((args) => args.includes('instrument')).length,
    helperRequests: () => requests.map((request) => request.split(' ')[0]),
    reset: () => {
      calls.length = 0;
      requests.length = 0;
    },
  };
}

/** The helper commands of a press: the blocking-dialog read, the tap, and the read after it. */
async function press(): Promise<void> {
  await runAndroidAutomationHelper(device, { action: 'focus' });
  await pressAndroid(device, 50, 50);
  await runAndroidAutomationHelper(device, { action: 'focus' });
}

test('a press served by an admitted session reads no install and launches nothing', async () => {
  const world = createDevice();
  await world.run(async () => {
    await captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
  });
  const launchesAfterWarmUp = world.instrumentLaunches();
  world.reset();

  await world.run(press);

  expect(world.helperRequests()).toEqual(['focus', 'input', 'focus']);
  expect(world.pmPathReads()).toBe(0);
  expect(world.instrumentLaunches()).toBe(launchesAfterWarmUp);

  // A capture may launch instrumentation, so it still checks the install, once.
  world.reset();
  await world.run(async () => {
    await captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
  });
  expect(world.pmPathReads()).toBe(1);
  expect(world.instrumentLaunches()).toBe(launchesAfterWarmUp);
});

test('a session started without an install check does not vouch for the install', async () => {
  const world = createDevice();
  // This capture checks no install, so the session it starts is not admitted.
  await captureAndroidSnapshotWithHelperSession({
    adb: world.provider.exec,
    adbProvider: world.provider,
    deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device),
    packageName: artifact.manifest.packageName,
    instrumentationRunner: artifact.manifest.instrumentationRunner,
    helperVersion: artifact.manifest.version,
    helperVersionCode: artifact.manifest.versionCode,
    helperSha256: artifact.manifest.sha256,
  });
  world.reset();

  await world.run(async () => await runAndroidAutomationHelper(device, { action: 'focus' }));

  expect(world.helperRequests()).toEqual(['focus']);
  expect(world.pmPathReads()).toBe(1);
});
