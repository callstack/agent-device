// A helper session generation is a held object: death is observed from its process, a stop or a
// send aimed at one generation never reaches the next, and two starts on one device never overlap.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';
import {
  captureAndroidSnapshotWithHelperSession,
  runAndroidSnapshotHelperSessionTouchCommand,
} from '../snapshot-helper-session.ts';
import {
  getLiveAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
  stopAndroidSnapshotHelperSession,
  type AndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';

beforeEach(resetAndroidSnapshotHelperSessions);
afterEach(resetAndroidSnapshotHelperSessions);

let deviceSequence = 0;

function createDevice() {
  deviceSequence += 1;
  const deviceKey = `android:emulator-generation-${deviceSequence}`;
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const sessionRequests: string[] = [];
  const provider = createPersistentSnapshotHelperProvider({
    calls,
    spawnArgs,
    processes,
    sessionRequests,
    sessionCommands: ['input', 'snapshot-immediate'],
    sessionInput: () => {},
  });
  const capture = async () =>
    await captureAndroidSnapshotWithHelperSession({
      adb: provider.exec,
      adbProvider: provider,
      deviceKey,
    });
  const live = async (): Promise<AndroidSnapshotHelperSession> => {
    const session = await getLiveAndroidSnapshotHelperSession(deviceKey);
    assert.ok(session, 'expected a live helper session');
    return session;
  };
  return { deviceKey, spawnArgs, processes, sessionRequests, capture, live };
}

test('a helper whose process reports its end only by event is not live', async () => {
  const device = createDevice();
  await device.capture();
  // An event-only provider: the process says it exited but never sets its status fields.
  device.processes[0]!.emit('exit', 0, null);
  assert.equal(device.processes[0]!.exitCode, null);

  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
});

test('a stop aimed at one generation leaves the newer session running', async () => {
  const device = createDevice();
  await device.capture();
  const first = await device.live();
  await stopAndroidSnapshotHelperSession(device.deviceKey);
  await device.capture();
  const second = await device.live();
  assert.notEqual(second, first);

  // A late failure handler of the first generation stops only what it held.
  assert.equal(
    await stopAndroidSnapshotHelperSession(device.deviceKey, { generation: first }),
    false,
  );
  assert.equal(await device.live(), second);
});

test('an input held for one generation is never sent to its replacement', async () => {
  const device = createDevice();
  await device.capture();
  const first = await device.live();
  await stopAndroidSnapshotHelperSession(device.deviceKey);
  await device.capture();
  device.sessionRequests.length = 0;

  const headers = await runAndroidSnapshotHelperSessionTouchCommand({
    deviceKey: device.deviceKey,
    session: first,
    action: 'input',
    helper: first.helper,
    payloadBase64: Buffer.from(JSON.stringify({ kind: 'tap', x: 1, y: 2 })).toString('base64'),
    timeoutMs: 2_000,
  });

  // Nothing was sent, so the caller falls back.
  assert.equal(headers, undefined);
  assert.deepEqual(
    device.sessionRequests.filter((request) => request.startsWith('input ')),
    [],
  );
});

test('two concurrent captures on one device start one helper', async () => {
  const device = createDevice();

  await Promise.all([device.capture(), device.capture()]);

  assert.equal(device.spawnArgs.length, 1);
});
