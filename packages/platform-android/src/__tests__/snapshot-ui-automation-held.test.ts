import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import { readAndroidCaptureFailureReason } from '@agent-device/contracts/android-snapshot-quality';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { AndroidAdbProvider } from '../adb-executor.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import { snapshotAndroid } from '../snapshot.ts';
import { createPersistentSnapshotHelperProvider } from './snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './test-utils/android-snapshot-helper.ts';

beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(() => resetAndroidSnapshotHelperSessions());

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

const HELD = 'Ui Automation[eventTypes=TYPES_ALL_MASK, notificationTimeout=0]\n';
const instrumentation = (name: string) =>
  `      mClass=ComponentInfo{${name}/${name}.Runner} mFinished=false\n`;

/** A device that refuses every helper session, and answers the holder check with `dump`. */
function refusingDevice(dump: string) {
  const spawnArgs: (readonly string[])[] = [];
  const oneShotAttempts: (readonly string[])[] = [];
  const provider = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs,
    processes: [],
    oneShotAttempts,
    oneShotXml: '<hierarchy><node text="one-shot" bounds="[0,0][10,10]" /></hierarchy>',
    sessionSnapshotMetadata: () => ({
      ok: 'false',
      errorType: 'com.callstack.agentdevice.snapshothelper.UiAutomationHeldException',
      message: 'Another client is connected to Android UiAutomation',
    }),
  });
  const helperAdb: AndroidAdbProvider = {
    ...provider,
    exec: async (args, options) =>
      args.join(' ').includes('dumpsys accessibility')
        ? { exitCode: 0, stdout: dump, stderr: '' }
        : await provider.exec(args, options),
  };
  const capture = async () =>
    await snapshotAndroid(device, {
      helperAdb,
      helperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      helperSessionScope: 'daemon-session',
    });
  return { capture, spawnArgs, oneShotAttempts };
}

test.each([
  {
    holder: 'an instrumentation tool',
    dump:
      HELD +
      instrumentation('com.callstack.agentdevice.snapshothelper') +
      instrumentation('com.example.tool'),
    message: /Another tool is using Android UiAutomation\. .*: com\.example\.tool$/,
  },
  {
    holder: 'a shell tool',
    dump: HELD,
    message: /Another tool is using Android UiAutomation$/,
  },
  {
    holder: 'a shell tool on Android 10',
    dump: `User state[attributes:{id=0, installedServiceCount=2, ${HELD}}\n`,
    message: /Another tool is using Android UiAutomation$/,
  },
])('$holder that holds UiAutomation fails the capture at once', async ({ dump, message }) => {
  const { capture, spawnArgs, oneShotAttempts } = refusingDevice(dump);

  for (const attempt of [1, 2]) {
    await assert.rejects(capture(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.match(error.message, message);
      assert.equal(readAndroidCaptureFailureReason(error), 'ui-automation-held');
      return true;
    });
    assert.equal(spawnArgs.length, attempt, 'the next capture asks the device again');
  }
  assert.equal(oneShotAttempts.length, 0, 'a one-shot run would be refused as well');
});

test('a refusal from a helper that was still ending falls back to a one-shot run', async () => {
  const { capture, oneShotAttempts } = refusingDevice('Bound services:{}\n');

  const answered = await capture();

  assert.equal(answered.nodes[0]?.label, 'one-shot');
  assert.equal(oneShotAttempts.length, 1);
});
