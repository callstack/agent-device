// Helper state is keyed by the adb route a command takes. Two routes that use the same serial never
// share a session, and the host adb and an unknown route keep serial keying.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import { ANDROID_EMULATOR as device } from './test-utils/device-fixtures.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact,
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';
import {
  resolveAndroidAdbProvider,
  withAndroidAdbProvider,
  type AndroidAdbExecutor,
  type AndroidAdbProvider,
} from '../adb-executor.ts';
import { createAndroidAdbRoute } from '../adb-transport.ts';
import { pressAndroid } from '../input-actions.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import {
  getLiveAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
  stopAndroidSnapshotHelperSessionForDevice,
} from '../snapshot-helper-session-lifecycle.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from '../snapshot-helper-retirement.ts';
import { createPersistentSnapshotHelperProvider } from './snapshot-helper-session.fixtures.ts';

beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(resetAndroidSnapshotHelperSessions);

const okExec: AndroidAdbExecutor = async () => ({ exitCode: 0, stdout: '', stderr: '' });

test('a route keeps one key through every provider wrapper, and two routes never share one', async () => {
  const route = createAndroidAdbRoute();
  const provider: AndroidAdbProvider = { exec: okExec, route };
  const wrapped = resolveAndroidAdbProvider(device, provider);

  const direct = getAndroidSnapshotHelperSessionDeviceKey(device, provider);
  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device, wrapped), direct);
  assert.equal(
    await withAndroidAdbProvider(provider, { serial: device.id }, async () =>
      getAndroidSnapshotHelperSessionDeviceKey(device),
    ),
    direct,
  );
  assert.notEqual(
    getAndroidSnapshotHelperSessionDeviceKey(device, {
      exec: okExec,
      route: createAndroidAdbRoute(),
    }),
    direct,
  );
  // The host adb, an unknown route and a bare executor key by serial, as before.
  const serialKey = `android:${device.id}`;
  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device), serialKey);
  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device, { exec: okExec }), serialKey);
  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device, okExec), serialKey);
});

test('a press on one route never reaches the helper session of another route with the same serial', async () => {
  const sessionRequests: string[] = [];
  const routeA: AndroidAdbProvider = {
    ...createPersistentSnapshotHelperProvider({
      calls: [],
      spawnArgs: [],
      processes: [],
      sessionRequests,
      sessionCommands: ['input', 'focus', 'snapshot-immediate'],
      sessionInput: () => {},
    }),
    snapshotHelperArtifact: artifact,
    route: createAndroidAdbRoute(),
  };
  const routeBCalls: (readonly string[])[] = [];
  // Route B reports the helper current, so nothing on it would stop route A's session.
  const routeB: AndroidAdbProvider = {
    exec: async (args) => {
      routeBCalls.push(args);
      return trustedInstalledSnapshotHelperResult(args) ?? { exitCode: 0, stdout: '', stderr: '' };
    },
    snapshotHelperArtifact: artifact,
    route: createAndroidAdbRoute(),
  };
  await withAndroidAdbProvider(routeA, { serial: device.id }, async () => {
    await captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
  });
  sessionRequests.length = 0;

  await withAndroidAdbProvider(routeB, { serial: device.id }, async () => {
    await pressAndroid(device, 10, 20);
  });

  assert.deepEqual(
    sessionRequests.filter((request) => request.startsWith('input ')),
    [],
  );
  assert.ok(routeBCalls.some((args) => args.join(' ') === 'shell input tap 10 20'));
});

test('session teardown by device stops the session a route started', async () => {
  const route = createAndroidAdbRoute();
  const provider: AndroidAdbProvider = {
    ...createPersistentSnapshotHelperProvider({ calls: [], spawnArgs: [], processes: [] }),
    snapshotHelperArtifact: artifact,
    route,
  };
  await withAndroidAdbProvider(provider, { serial: device.id }, async () => {
    await captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
  });
  const key = getAndroidSnapshotHelperSessionDeviceKey(device, provider);
  assert.ok(await getLiveAndroidSnapshotHelperSession(key));

  await stopAndroidSnapshotHelperSessionForDevice(device);

  assert.equal(await getLiveAndroidSnapshotHelperSession(key), undefined);
});
