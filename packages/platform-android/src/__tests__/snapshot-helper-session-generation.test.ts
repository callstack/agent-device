// A helper session generation is a held object: death is observed from its process, a stop or a
// send aimed at one generation never reaches the next, and two starts on one device never overlap.
import assert from 'node:assert/strict';
import type net from 'node:net';
import { afterEach, beforeEach, test, vi } from 'vitest';
import {
  captureAndroidSnapshotWithHelperSession,
  captureFromAndroidSnapshotHelperSession,
  runAndroidSnapshotHelperSessionTouchCommand,
} from '../snapshot-helper-session.ts';
import {
  acquireAndroidSnapshotHelperSession,
  closeAndroidAdbRoute,
  getLiveAndroidSnapshotHelperSession,
  holdAndroidSnapshotHelperSessionForOperation,
  resetAndroidSnapshotHelperSessions,
  retireFailedAndroidSnapshotHelperSession,
  stopAndroidSnapshotHelperSession,
  trackAndroidHelperRouteOperation,
  type AndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import { isAndroidSnapshotHelperSessionGenerationChanged } from '../snapshot-helper-session-protocol.ts';
import {
  getAndroidSnapshotHelperSessionDeviceKey,
  recordAndroidSnapshotHelperRelease,
  recoverAndroidSnapshotHelperRetirement,
} from '../snapshot-helper-retirement.ts';
import { createAndroidAdbRoute } from '../adb-transport.ts';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import {
  createPersistentSnapshotHelperProvider,
  FakeAndroidProcess,
  androidHelperRuntimeProbeResult,
  isAndroidHelperRuntimeForceStop,
  isAndroidHelperRuntimeProbe,
} from './snapshot-helper-session.fixtures.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import { retireAndroidSnapshotHelperAfterContentFailure } from '../snapshot-helper-runtime.ts';
import { withAndroidAdbProvider, type AndroidAdbProvider } from '../adb-executor.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  currentInstallCheck,
} from './test-utils/android-snapshot-helper.ts';

beforeEach(resetAndroidSnapshotHelperSessions);
afterEach(resetAndroidSnapshotHelperSessions);

let deviceSequence = 0;

function createDevice(options: { sessionReadyDelayMs?: number; servers?: net.Server[] } = {}) {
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
    ...options,
  });
  const capture = async (signal?: AbortSignal) =>
    await captureAndroidSnapshotWithHelperSession(
      { adb: provider.exec, adbProvider: provider, deviceKey, ...(signal ? { signal } : {}) },
      currentInstallCheck(),
    );
  const live = async (): Promise<AndroidSnapshotHelperSession> => {
    const session = await getLiveAndroidSnapshotHelperSession(deviceKey);
    assert.ok(session, 'expected a live helper session');
    return session;
  };
  return { deviceKey, provider, spawnArgs, processes, sessionRequests, capture, live };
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

  // Refused with the typed reason, so the caller never runs one-shot over the replacement.
  await assert.rejects(
    runAndroidSnapshotHelperSessionTouchCommand({
      deviceKey: device.deviceKey,
      session: first,
      action: 'input',
      helper: first.helper,
      payloadBase64: Buffer.from(JSON.stringify({ kind: 'tap', x: 1, y: 2 })).toString('base64'),
      timeoutMs: 2_000,
    }),
    isAndroidSnapshotHelperSessionGenerationChanged,
  );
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

test('captures queued behind a failed start meet its backoff instead of starting again', async () => {
  deviceSequence += 1;
  const deviceKey = `android:emulator-generation-${deviceSequence}`;
  let spawns = 0;
  const provider = {
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    spawn: () => {
      spawns += 1;
      // The helper ends before it reports readiness, so every start fails.
      const process = new FakeAndroidProcess();
      setImmediate(() => process.emitExit(1, null));
      return process;
    },
  } as unknown as AndroidAdbProvider;
  const capture = async () =>
    await captureAndroidSnapshotWithHelperSession(
      { adb: provider.exec, adbProvider: provider, deviceKey, commandTimeoutMs: 5_000 },
      currentInstallCheck(),
    );

  await Promise.all([capture(), capture(), capture()]);

  assert.equal(spawns, 1);
});

test('a capture waiting behind another start gives up its turn when it is cancelled', async () => {
  const device = createDevice({ sessionReadyDelayMs: 300 });
  const first = device.capture();
  const controller = new AbortController();
  const cancellation = new Error('caller deadline');
  const second = device.capture(controller.signal);
  setTimeout(() => controller.abort(cancellation), 20);

  const startedAt = Date.now();
  await assert.rejects(second, cancellation);
  assert.ok(Date.now() - startedAt < 250, 'the cancelled capture waited for the other start');
  await first;
});

test('a start that finishes after its route closed is never published', async () => {
  const route = createAndroidAdbRoute();
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider: AndroidAdbProvider = {
    ...createPersistentSnapshotHelperProvider({
      calls: [],
      spawnArgs,
      processes,
      sessionReadyDelayMs: 100,
    }),
    route,
  };
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, provider);
  const capture = captureAndroidSnapshotWithHelperSession(
    { adb: provider.exec, adbProvider: provider, deviceKey },
    currentInstallCheck(),
  );
  await vi.waitFor(() => assert.equal(spawnArgs.length, 1));

  await closeAndroidAdbRoute(route);

  assert.equal(await capture, undefined);
  assert.equal(await getLiveAndroidSnapshotHelperSession(deviceKey), undefined);
  assert.equal(processes[0]!.killed, true);
});

test('a route close waits for the operation running on it', async () => {
  const route = createAndroidAdbRoute();
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, {
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    route,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const operation = trackAndroidHelperRouteOperation(deviceKey, async () => await gate);
  let closed = false;
  const closing = closeAndroidAdbRoute(route).then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);

  release();
  await Promise.all([operation, closing]);
  assert.equal(closed, true);
});

test('a capture held for a replaced generation is refused and reaches nothing', async () => {
  const device = createDevice();
  await device.capture();
  const options = {
    adb: device.provider.exec,
    adbProvider: device.provider,
    deviceKey: device.deviceKey,
  };
  const held = await acquireAndroidSnapshotHelperSession(options, currentInstallCheck());
  assert.ok(held);
  await stopAndroidSnapshotHelperSession(device.deviceKey, { generation: held.session });
  await device.capture();
  device.sessionRequests.length = 0;

  await assert.rejects(
    captureFromAndroidSnapshotHelperSession(held, options),
    isAndroidSnapshotHelperSessionGenerationChanged,
  );
  assert.deepEqual(device.sessionRequests, []);
  assert.equal(device.spawnArgs.length, 2);
});

test('a retirement that lost to another stop writes no backoff', async () => {
  const device = createDevice();
  await device.capture();
  const first = await device.live();
  await stopAndroidSnapshotHelperSession(device.deviceKey, { generation: first });

  await retireFailedAndroidSnapshotHelperSession({
    session: first,
    failedAfterMs: 10,
    fallbackBudgetMs: 10_000,
    reusedSessionTimedOut: false,
    cause: new Error('late failure'),
  });
  await device.capture();

  assert.equal(
    device.spawnArgs.length,
    2,
    'the next capture starts a helper instead of backing off',
  );
});

/** A device on a lease route, where captures run through the provider scope as commands do. */
function createScopedDevice(sessionReadyDelayMs = 0) {
  const spawnArgs: (readonly string[])[] = [];
  const calls: (readonly string[])[] = [];
  const provider: AndroidAdbProvider = {
    ...createPersistentSnapshotHelperProvider({
      calls,
      spawnArgs,
      processes: [],
      sessionCommands: ['snapshot-immediate'],
      sessionReadyDelayMs,
    }),
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  };
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, provider);
  const inScope = async <T>(run: () => Promise<T>) =>
    await withAndroidAdbProvider(provider, { serial: ANDROID_EMULATOR.id }, run);
  const daemonCapture = async () =>
    await inScope(
      async () =>
        await captureAndroidUiHierarchy(ANDROID_EMULATOR, { helperSessionScope: 'daemon-session' }),
    );
  return { provider, deviceKey, spawnArgs, calls, inScope, daemonCapture };
}

test('a command capture that reused a starting session leaves it to its owner', async () => {
  const device = createScopedDevice(100);
  const owner = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  // No session is registered yet, so this command capture expects to release what it uses.
  await device.inScope(async () => await captureAndroidUiHierarchy(ANDROID_EMULATOR));
  await owner;

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
  assert.equal(device.spawnArgs.length, 1);
});

test('a hold releases only the generation it started', async () => {
  const device = createScopedDevice();
  let startOther!: () => void;
  // Registered outside the hold, so this capture runs as another operation.
  const other = new Promise<void>((resolve) => {
    startOther = resolve;
  }).then(async () => await device.daemonCapture());

  await holdAndroidSnapshotHelperSessionForOperation(device.deviceKey, async () => {
    startOther();
    await other;
  });

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
});

test('content recovery leaves alone a live helper another operation owns', async () => {
  const device = createScopedDevice();
  await device.daemonCapture();
  const session = await getLiveAndroidSnapshotHelperSession(device.deviceKey);
  device.calls.length = 0;

  await retireAndroidSnapshotHelperAfterContentFailure({
    adb: device.provider.exec,
    deviceKey: device.deviceKey,
    packageName: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.packageName,
    cause: new Error('unusable content from a one-shot run'),
  });

  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), session);
  assert.equal(device.calls.filter(isAndroidHelperRuntimeForceStop).length, 0);
});

test('two entries that meet one pending release recover it once', async () => {
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, {
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    route: createAndroidAdbRoute(),
  });
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbProvider['exec'] = async (args) => {
    calls.push(args);
    return isAndroidHelperRuntimeProbe(args)
      ? androidHelperRuntimeProbeResult('released')
      : { exitCode: 0, stdout: '', stderr: '' };
  };
  await recordAndroidSnapshotHelperRelease({
    deviceKey,
    packageName: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.packageName,
    adb,
    cause: new Error('release not proven'),
    release: 'unknown',
  });

  await Promise.all([
    recoverAndroidSnapshotHelperRetirement({ deviceKey, adb }),
    recoverAndroidSnapshotHelperRetirement({ deviceKey, adb }),
  ]);

  assert.equal(calls.filter(isAndroidHelperRuntimeForceStop).length, 1);
});

test('a reset during a start leaves no session and ends the started helper', async () => {
  const device = createDevice({ sessionReadyDelayMs: 100 });
  const capture = device.capture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  await resetAndroidSnapshotHelperSessions();
  await capture;

  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
  assert.equal(device.processes[0]!.killed, true);
});

test('a read that fails on the wire marks its generation dead for every later command', async () => {
  const servers: net.Server[] = [];
  const device = createDevice({ servers });
  await device.capture();
  const options = {
    adb: device.provider.exec,
    adbProvider: device.provider,
    deviceKey: device.deviceKey,
    ownsHelperSession: false,
  };
  const held = await acquireAndroidSnapshotHelperSession(options, currentInstallCheck());
  assert.ok(held);
  // The listener goes away while the process keeps running, so no exit event marks it dead.
  await new Promise<void>((resolve) => servers[0]!.close(() => resolve()));

  await assert.rejects(captureFromAndroidSnapshotHelperSession(held, options));

  assert.deepEqual(held.session.state, { kind: 'dead', reason: 'exchange-failed' });
  assert.equal(device.processes[0]!.killed, false, 'the owner, not this read, retires it');
});
