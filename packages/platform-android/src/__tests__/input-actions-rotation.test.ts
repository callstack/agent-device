import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidAdbProvider } from '../adb-executor.ts';
import { withAndroidAdbProvider } from '../adb-provider-scope.ts';
import { setAndroidOrientation, unlockAndroidOrientation } from '../input-actions.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import { snapshotAndroid } from '../snapshot.ts';
import {
  createPersistentSnapshotHelperProvider,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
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

// Android puts back the rotation from before the helper connected once the helper has ended.
test.each([
  { change: 'orientation', run: () => setAndroidOrientation(device, 'landscape-left'), writes: 2 },
  { change: 'an unlock', run: () => unlockAndroidOrientation(device), writes: 1 },
])('$change is written after the running helper ended', async ({ run, writes }) => {
  const processes: FakeAndroidProcess[] = [];
  const helperEndedAtWrite: boolean[] = [];
  const fake = createPersistentSnapshotHelperProvider({ calls: [], spawnArgs: [], processes });
  const provider: AndroidAdbProvider = {
    ...fake,
    exec: async (args, options) => {
      const command = args.join(' ');
      if (command.includes('settings put system')) {
        helperEndedAtWrite.push(processes[0]!.exitCode !== null);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (command.includes('dumpsys display')) {
        return { exitCode: 0, stdout: '  mCurrentOrientation=1\n', stderr: '' };
      }
      return await fake.exec(args, options);
    },
  };

  await withAndroidAdbProvider(provider, { serial: device.id }, async () => {
    const capture = async () =>
      await snapshotAndroid(device, {
        helperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
        helperSessionScope: 'daemon-session',
      });
    await capture();
    await run();
    assert.deepEqual(
      helperEndedAtWrite,
      Array.from({ length: writes }, () => true),
    );

    await capture();
    assert.equal(processes.length, 2, 'the next capture starts a helper at once');
  });
});
