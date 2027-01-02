import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidAdbProvider } from '../adb-executor.ts';
import { withAndroidAdbProvider } from '../adb-provider-scope.ts';
import { setAndroidOrientation, unlockAndroidOrientation } from '../input-actions.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import {
  closeAndroidAdbRoute,
  getLiveAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
  stopAndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from '../snapshot-helper-retirement.ts';
import { snapshotAndroid } from '../snapshot.ts';
import {
  createPersistentSnapshotHelperProvider,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './test-utils/android-snapshot-helper.ts';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';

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

test('stopping a helper restores the locked orientation after the helper ended', async () => {
  const processes: FakeAndroidProcess[] = [];
  const writes: { args: readonly string[]; helperEnded: boolean }[] = [];
  const fake = createPersistentSnapshotHelperProvider({ calls: [], spawnArgs: [], processes });
  const provider: AndroidAdbProvider = {
    ...fake,
    exec: async (args, options) => {
      const command = args.join(' ');
      if (command.includes('settings put system')) {
        const last = processes.at(-1);
        writes.push({ args, helperEnded: last ? last.exitCode !== null : true });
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
    await setAndroidOrientation(device, 'landscape-left');
    writes.length = 0;

    await capture();
    const session = await getLiveAndroidSnapshotHelperSession(
      getAndroidSnapshotHelperSessionDeviceKey(device),
    );
    assert.ok(session);
    await stopAndroidSnapshotHelperSession(session);

    assert.deepEqual(writes, [
      {
        args: ['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'],
        helperEnded: true,
      },
      {
        args: ['shell', 'settings', 'put', 'system', 'user_rotation', '1'],
        helperEnded: true,
      },
    ]);

    // Unlocking clears the lock, so a later helper stop writes nothing.
    writes.length = 0;
    await unlockAndroidOrientation(device);
    writes.length = 0;
    await capture();
    const unlockedSession = await getLiveAndroidSnapshotHelperSession(
      getAndroidSnapshotHelperSessionDeviceKey(device),
    );
    assert.ok(unlockedSession);
    await stopAndroidSnapshotHelperSession(unlockedSession);
    assert.deepEqual(writes, []);
  });
});

test('closing the route restores the lock once after the helper stops and forgets it', async () => {
  const processes: FakeAndroidProcess[] = [];
  const writes: (readonly string[])[] = [];
  const fake = createPersistentSnapshotHelperProvider({ calls: [], spawnArgs: [], processes });
  const provider: AndroidAdbProvider = {
    ...fake,
    exec: async (args, options) => {
      const command = args.join(' ');
      if (command.includes('settings put system')) {
        writes.push(args);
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
    await setAndroidOrientation(device, 'landscape-left');
    writes.length = 0;

    await capture();
    await closeAndroidAdbRoute(provider.route!);
    assert.deepEqual(writes, [
      ['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'],
      ['shell', 'settings', 'put', 'system', 'user_rotation', '1'],
    ]);

    // Forgotten on close: closing again writes nothing.
    writes.length = 0;
    await closeAndroidAdbRoute(provider.route!);
    assert.deepEqual(writes, []);
  });
});

test('a failing orientation restore after helper stop logs a warning and does not throw', async () => {
  const processes: FakeAndroidProcess[] = [];
  let failRestore = false;
  const fake = createPersistentSnapshotHelperProvider({ calls: [], spawnArgs: [], processes });
  const provider: AndroidAdbProvider = {
    ...fake,
    exec: async (args, options) => {
      const command = args.join(' ');
      if (command.includes('settings put system')) {
        if (failRestore) throw new Error('settings write failed');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (command.includes('dumpsys display')) {
        return { exitCode: 0, stdout: '  mCurrentOrientation=1\n', stderr: '' };
      }
      return await fake.exec(args, options);
    },
  };

  await withAndroidAdbProvider(provider, { serial: device.id }, async () => {
    await setAndroidOrientation(device, 'landscape-left');
    await snapshotAndroid(device, {
      helperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      helperSessionScope: 'daemon-session',
    });
    const session = await getLiveAndroidSnapshotHelperSession(
      getAndroidSnapshotHelperSessionDeviceKey(device),
    );
    assert.ok(session);
    failRestore = true;

    await withDiagnosticsScope({}, async () => {
      await stopAndroidSnapshotHelperSession(session);
      assert.equal(countDiagnosticEventsByPhase(['android_orientation_restore_failed']), 1);
    });
  });
});
