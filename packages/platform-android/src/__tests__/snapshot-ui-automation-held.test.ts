import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import { readAndroidCaptureFailureReason } from '@agent-device/contracts/android-snapshot-quality';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { withAndroidAdbProvider, type AndroidAdbProvider } from '../adb-executor.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import { snapshotAndroid } from '../snapshot.ts';
import { readAndroidTouchHelperViewportReading } from '../touch-helper.ts';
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

const OWN_HELPER = 'com.callstack.agentdevice.snapshothelper';
const REFUSAL = {
  ok: 'false',
  errorType: `${OWN_HELPER}.UiAutomationHeldException`,
  message: 'Another client is connected to Android UiAutomation',
};
// What `am instrument -w` printed on an Android 17 emulator when another tool was connected.
const REFUSED_RUN = [
  'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
  ...Object.entries(REFUSAL).map(([key, value]) => `INSTRUMENTATION_STATUS: ${key}=${value}`),
  'INSTRUMENTATION_STATUS_CODE: 1',
  'INSTRUMENTATION_RESULT: shortMsg=Process crashed.',
  'INSTRUMENTATION_CODE: 0',
].join('\n');
const instrumentation = (name: string) =>
  `      mClass=ComponentInfo{${name}/${name}.Runner} mFinished=false\n`;

/** A device that refuses the helper UiAutomation, in a session and in a one-shot run. */
function refusingDevice(processes: string | Error) {
  const provider = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs: [],
    processes: [],
    sessionSnapshotMetadata: () => REFUSAL,
  });
  const helperAdb: AndroidAdbProvider = {
    ...provider,
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    exec: async (args, options) => {
      if (args.join(' ').includes('dumpsys activity processes')) {
        if (processes instanceof Error) throw processes;
        return { exitCode: 0, stdout: processes, stderr: '' };
      }
      return args.includes('instrument')
        ? { exitCode: 0, stdout: REFUSED_RUN, stderr: '' }
        : await provider.exec(args, options);
    },
  };
  return async <T>(read: () => Promise<T>) =>
    await withAndroidAdbProvider(helperAdb, { serial: device.id }, read);
}

const snapshot = () => snapshotAndroid(device, { helperSessionScope: 'daemon-session' });
const viewport = () => readAndroidTouchHelperViewportReading(device);

test.each([
  {
    holder: 'an instrumentation tool',
    processes: instrumentation(OWN_HELPER) + instrumentation('com.example.tool'),
    message: /Another tool is using Android UiAutomation\. .*: com\.example\.tool$/,
  },
  {
    holder: 'a shell tool, which leaves no name',
    processes: '',
    message: /Another tool is using Android UiAutomation$/,
  },
  {
    holder: "only agent-device's own helper",
    processes: instrumentation(OWN_HELPER),
    message: /Android UiAutomation is already in use$/,
  },
  {
    holder: 'a holder that the device does not show',
    processes: new AppError('COMMAND_FAILED', 'adb timed out'),
    message: /Android UiAutomation is already in use$/,
  },
])('a refused snapshot and a refused gesture read name $holder', async ({ processes, message }) => {
  const onDevice = refusingDevice(processes);

  for (const read of [snapshot, viewport]) {
    await assert.rejects(onDevice<unknown>(read), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.match(error.message, message);
      assert.equal(readAndroidCaptureFailureReason(error), 'ui-automation-held');
      return true;
    });
  }
});
