// Counts the helper install check (`pm path`) at the command seams that share it: a live helper
// session proves its build is installed, because replacing or removing the APK ends the session.
import { afterEach, beforeEach, test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import assert from 'node:assert/strict';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './test-utils/android-snapshot-helper.ts';
import { pressAndroid } from '../input-actions.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import { withAndroidAdbProvider, type AndroidAdbProvider } from '../adb-executor.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';

const PM_PATH = `shell pm path ${ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.packageName}`;

beforeEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

type World = {
  calls: (readonly string[])[];
  processes: FakeAndroidProcess[];
  spawnArgs: (readonly string[])[];
  helperTaps: number;
  provider: AndroidAdbProvider;
};

function createWorld(): World {
  const world = {
    calls: [],
    processes: [],
    spawnArgs: [],
    helperTaps: 0,
  } as unknown as World;
  world.provider = {
    ...createPersistentSnapshotHelperProvider({
      calls: world.calls,
      spawnArgs: world.spawnArgs,
      processes: world.processes,
      sessionCommands: ['input', 'snapshot-immediate'],
      sessionInput: (input) => {
        if (input.kind === 'tap') world.helperTaps += 1;
      },
    }),
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  };
  return world;
}

async function onDevice<T>(world: World, run: () => Promise<T>): Promise<T> {
  return await withAndroidAdbProvider(world.provider, { serial: ANDROID_EMULATOR.id }, run);
}

async function capture(world: World): Promise<void> {
  await onDevice(world, async () => {
    await captureAndroidUiHierarchy(ANDROID_EMULATOR, { helperSessionScope: 'daemon-session' });
  });
}

function pmPathCount(world: World): number {
  return world.calls.filter((args) => args.join(' ') === PM_PATH).length;
}

test('a press and a capture over a live helper session issue no install check', async () => {
  const world = createWorld();
  await capture(world);
  assert.equal(world.spawnArgs.length, 1);

  world.calls.length = 0;
  await onDevice(world, async () => await pressAndroid(ANDROID_EMULATOR, 50, 50));
  assert.equal(world.helperTaps, 1);
  assert.equal(pmPathCount(world), 0);

  world.calls.length = 0;
  await capture(world);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(pmPathCount(world), 0);
});

test('the command after the helper session exits reads the install once', async () => {
  const world = createWorld();
  await capture(world);
  // The device force-stops the helper, as an APK replacement does, which ends the session process.
  world.processes[0]!.emitExit(1, null);

  world.calls.length = 0;
  await capture(world);
  assert.equal(pmPathCount(world), 1);
  assert.equal(world.spawnArgs.length, 2);
});
