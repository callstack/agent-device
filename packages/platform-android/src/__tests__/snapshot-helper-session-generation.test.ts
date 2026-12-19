// A helper session generation is a held object: every launch, stop and recovery on a device is
// decided in that device's turn, so a command that lost its generation never reaches the next one.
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
  rejectAndroidHelperContent,
  resetAndroidSnapshotHelperSessions,
  retireFailedAndroidSnapshotHelperSession,
  runAndroidHelperOneShot,
  runAndroidHelperOperation,
  stopAndroidSnapshotHelperSession,
  trackAndroidHelperRouteOperation,
  type AndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import { isAndroidSnapshotHelperSessionGenerationChanged } from '../snapshot-helper-session-protocol.ts';
import {
  getAndroidSnapshotHelperSessionDeviceKey,
  recordAndroidSnapshotHelperRelease,
} from '../snapshot-helper-retirement.ts';
import { createAndroidAdbRoute } from '../adb-transport.ts';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import {
  createPersistentSnapshotHelperProvider,
  FakeAndroidProcess,
  androidHelperRuntimeProbeResult,
  isAndroidHelperRuntimeForceStop,
  isAndroidHelperRuntimeProbe,
  type PersistentSnapshotHelperProviderOptions,
} from './snapshot-helper-session.fixtures.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import { readAndroidTouchHelperViewportReading } from '../touch-helper.ts';
import { prepareAndroidAutomationHelper } from '../automation-helper-artifact.ts';
import {
  withAndroidAdbProvider,
  type AndroidAdbExecutor,
  type AndroidAdbProvider,
} from '../adb-executor.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact,
  currentInstallCheck,
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';

beforeEach(resetAndroidSnapshotHelperSessions);
afterEach(resetAndroidSnapshotHelperSessions);

const PACKAGE = artifact.manifest.packageName;
let deviceSequence = 0;

function barrier() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const forceStops = (calls: readonly (readonly string[])[]) =>
  calls.filter(isAndroidHelperRuntimeForceStop).length;
const oneShotLaunches = (calls: readonly (readonly string[])[]) =>
  calls.filter((args) => args.includes('instrument')).length;

type DeviceOptions = Partial<PersistentSnapshotHelperProviderOptions> & {
  /** Wraps the device's adb, to hold or fail one call. */
  wrapExec?: (exec: AndroidAdbExecutor) => AndroidAdbExecutor;
};

/** A device on a route of its own. `stallNextRead` holds the next snapshot reply until it is dropped. */
function createDevice(options: DeviceOptions = {}) {
  deviceSequence += 1;
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const sessionRequests: string[] = [];
  const sockets: net.Socket[] = [];
  let stallNext = false;
  const { wrapExec, ...providerOptions } = options;
  const base = createPersistentSnapshotHelperProvider({
    calls,
    spawnArgs,
    processes,
    sessionRequests,
    sockets,
    sessionCommands: ['input', 'snapshot-immediate'],
    sessionInput: () => {},
    captureResponseDelayMs: () => (stallNext ? ((stallNext = false), 60_000) : 0),
    oneShotXml: '<hierarchy><node text="one-shot snapshot" bounds="[0,0][10,10]" /></hierarchy>',
    ...providerOptions,
  });
  const provider: AndroidAdbProvider = {
    ...base,
    exec: wrapExec ? wrapExec(base.exec) : base.exec,
    snapshotHelperArtifact: artifact,
  };
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, provider);
  const options_ = { adb: provider.exec, adbProvider: provider, deviceKey };
  const capture = async (signal?: AbortSignal) =>
    await captureAndroidSnapshotWithHelperSession(
      { ...options_, ...(signal ? { signal } : {}) },
      currentInstallCheck(),
    );
  const live = async (): Promise<AndroidSnapshotHelperSession> => {
    const session = await getLiveAndroidSnapshotHelperSession(deviceKey);
    assert.ok(session, 'expected a live helper session');
    return session;
  };
  const inScope = async <T>(run: () => Promise<T>) =>
    await withAndroidAdbProvider(provider, { serial: ANDROID_EMULATOR.id }, run);
  const daemonCapture = async () =>
    await inScope(
      async () =>
        await captureAndroidUiHierarchy(ANDROID_EMULATOR, { helperSessionScope: 'daemon-session' }),
    );
  return {
    sequence: deviceSequence,
    deviceKey,
    provider,
    options: options_,
    calls,
    spawnArgs,
    processes,
    sessionRequests,
    capture,
    live,
    inScope,
    daemonCapture,
    stallNextRead: () => {
      stallNext = true;
    },
    dropConnections: () => {
      for (const socket of sockets) socket.destroy();
    },
    reads: () => sessionRequests.filter((request) => request.startsWith('snapshot')).length,
  };
}

/** Another command stops the device's generation and starts its successor. */
async function replaceGeneration(device: ReturnType<typeof createDevice>) {
  const replaced = await device.live();
  await stopAndroidSnapshotHelperSession(replaced, { force: true });
  await device.daemonCapture();
  const successor = await device.live();
  assert.notEqual(successor, replaced);
  return successor;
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
  await stopAndroidSnapshotHelperSession(first);
  await device.capture();
  const second = await device.live();

  assert.equal(await stopAndroidSnapshotHelperSession(first), false);
  assert.equal(await device.live(), second);
});

test('an input held for one generation is never sent to its replacement', async () => {
  const device = createDevice();
  await device.capture();
  const first = await device.live();
  await stopAndroidSnapshotHelperSession(first);
  await device.capture();
  device.sessionRequests.length = 0;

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
  const device = createDevice({ sessionReadyDelayMs: 100 });
  const capture = device.capture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  await closeAndroidAdbRoute(device.provider.route!);

  assert.equal(await capture, undefined);
  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
  assert.equal(device.processes[0]!.killed, true);
});

test('a route close waits for the operation running on it', async () => {
  const route = createAndroidAdbRoute();
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, {
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    route,
  });
  const gate = barrier();
  const operation = trackAndroidHelperRouteOperation(deviceKey, async () => await gate.opened);
  let closed = false;
  const closing = closeAndroidAdbRoute(route).then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);

  gate.open();
  await Promise.all([operation, closing]);
  assert.equal(closed, true);
});

test('a route close stays bounded while a start waits on a forward that never answers', async () => {
  const forward = barrier();
  let forwarded = false;
  const device = createDevice({
    wrapExec: (exec) => async (args, options) => {
      if (args[0] === 'forward' && args[1]?.startsWith('tcp:')) {
        forwarded = true;
        await forward.opened;
      }
      return await exec(args, options);
    },
  });
  const capture = device.capture();
  await vi.waitFor(() => assert.equal(forwarded, true));

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const closing = closeAndroidAdbRoute(device.provider.route!);
    // The drain deadline, then the bound on the stop's own turn.
    await vi.advanceTimersByTimeAsync(12_000);
    await closing;
  } finally {
    vi.useRealTimers();
  }
  forward.open();

  assert.equal(await capture, undefined);
  assert.equal(device.spawnArgs.length, 0, 'the late start launched nothing on the closed route');
});

test('a route close stops the ready session even when a tracked operation outlives the drain', async () => {
  const device = createDevice();
  await device.capture();
  const session = await device.live();
  const operation = barrier();
  const running = trackAndroidHelperRouteOperation(
    device.deviceKey,
    async () => await operation.opened,
  );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const closing = closeAndroidAdbRoute(device.provider.route!);
    await vi.advanceTimersByTimeAsync(10_000);
    await closing;
  } finally {
    vi.useRealTimers();
  }

  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
  assert.equal(session.state.kind, 'stopping');
  assert.ok(device.sessionRequests.some((request) => request.startsWith('quit ')));
  operation.open();
  await running;
});

test('a capture held for a replaced generation is refused and reaches nothing', async () => {
  const device = createDevice();
  await device.capture();
  const held = await acquireAndroidSnapshotHelperSession(device.options, currentInstallCheck());
  assert.ok(held);
  await stopAndroidSnapshotHelperSession(held.session);
  await device.capture();
  device.sessionRequests.length = 0;

  await assert.rejects(
    captureFromAndroidSnapshotHelperSession(held, device.options),
    isAndroidSnapshotHelperSessionGenerationChanged,
  );
  assert.deepEqual(device.sessionRequests, []);
  assert.equal(device.spawnArgs.length, 2);
});

test('a retirement that lost to another stop writes no backoff and allows no fallback', async () => {
  const device = createDevice();
  await device.capture();
  const first = await device.live();
  await stopAndroidSnapshotHelperSession(first);

  await assert.rejects(
    retireFailedAndroidSnapshotHelperSession({
      session: first,
      command: 'snapshot',
      failedAfterMs: 10,
      fallbackBudgetMs: 10_000,
      reusedSessionTimedOut: false,
      cause: new Error('late failure'),
    }),
    isAndroidSnapshotHelperSessionGenerationChanged,
  );
  await device.capture();

  assert.equal(device.spawnArgs.length, 2, 'the next capture starts instead of backing off');
});

test('a read whose generation was replaced while it waited is refused, not answered one-shot', async () => {
  const device = createDevice();
  await device.capture();
  const held = await acquireAndroidSnapshotHelperSession(device.options, currentInstallCheck());
  assert.ok(held);
  device.stallNextRead();
  const read = captureFromAndroidSnapshotHelperSession(held, device.options);
  await vi.waitFor(() => assert.equal(device.reads(), 2));

  const successor = await replaceGeneration(device);
  device.dropConnections();

  await assert.rejects(read, isAndroidSnapshotHelperSessionGenerationChanged);
  assert.equal(await device.live(), successor);
  assert.equal(oneShotLaunches(device.calls), 0);
});

test('a snapshot whose session was replaced mid-read borrows the successor, never one-shot', async () => {
  const device = createDevice();
  await device.daemonCapture();
  device.stallNextRead();
  const read = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.reads(), 2));

  const successor = await replaceGeneration(device);
  device.dropConnections();

  const capture = await read;
  assert.equal(capture.metadata.helperTransport, 'persistent-session');
  assert.equal(oneShotLaunches(device.calls), 0);
  assert.equal(await device.live(), successor);
  assert.equal(successor.process.killed, false);
});

test('a snapshot whose own session failed answers through one checked one-shot run', async () => {
  const device = createDevice();
  await device.daemonCapture();
  device.stallNextRead();
  const read = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.reads(), 2));
  device.dropConnections();

  const capture = await read;
  assert.equal(capture.metadata.helperTransport, 'instrumentation');
  assert.equal(oneShotLaunches(device.calls), 1);
});

test('a viewport reply lost on a replaced generation runs no one-shot over the successor', async () => {
  const device = createDevice({ stalledCommands: ['viewport'] });
  await device.daemonCapture();
  const viewport = device.inScope(
    async () => await readAndroidTouchHelperViewportReading(ANDROID_EMULATOR),
  );
  await vi.waitFor(() =>
    assert.ok(device.sessionRequests.some((request) => request.startsWith('viewport'))),
  );

  const successor = await replaceGeneration(device);
  device.dropConnections();

  await assert.rejects(viewport, isAndroidSnapshotHelperSessionGenerationChanged);
  assert.equal(oneShotLaunches(device.calls), 0);
  assert.equal(await device.live(), successor);
});

/** A command on the same route whose own adb behaves differently, with no session spawn. */
function sameRouteCommand(
  device: ReturnType<typeof createDevice>,
  exec: AndroidAdbExecutor,
  overrides: Partial<AndroidAdbProvider> = {},
) {
  const { spawn: _spawn, ...withoutSpawn } = device.provider;
  const provider = { ...withoutSpawn, exec, ...overrides } as AndroidAdbProvider;
  return withAndroidAdbProvider(
    provider,
    { serial: ANDROID_EMULATOR.id },
    async () => await captureAndroidUiHierarchy(ANDROID_EMULATOR),
  );
}

test('a one-shot failure while another command starts a session leaves that session alone', async () => {
  const device = createDevice({ sessionReadyDelayMs: 200 });
  const owner = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  await assert.rejects(
    sameRouteCommand(device, async (args, options) =>
      args.includes('instrument')
        ? { exitCode: 1, stdout: '', stderr: 'INSTRUMENTATION_FAILED' }
        : await device.provider.exec(args, options),
    ),
  );
  await owner;

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
  assert.equal(forceStops(device.calls), 0);
});

test('an install failure while another command starts a session leaves that session alone', async () => {
  const device = createDevice({ sessionReadyDelayMs: 200 });
  const owner = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  // Another build, so the install memo of the starting command does not answer for this one.
  const otherBuild = {
    ...artifact,
    manifest: { ...artifact.manifest, versionCode: artifact.manifest.versionCode + 1 },
  };
  await assert.rejects(
    sameRouteCommand(
      device,
      async (args, options) =>
        trustedInstalledSnapshotHelperResult(args)
          ? { exitCode: 1, stdout: '', stderr: 'error: device offline' }
          : await device.provider.exec(args, options),
      { snapshotHelperArtifact: otherBuild },
    ),
  );
  await owner;

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
  assert.equal(forceStops(device.calls), 0);
});

/** A device whose release probe cannot be read, with a release the last teardown left pending. */
async function createDeviceWithUnreadableRelease() {
  const device = createDevice({
    sessionReadyDelayMs: 200,
    wrapExec: (exec) => async (args, options) =>
      isAndroidHelperRuntimeProbe(args)
        ? androidHelperRuntimeProbeResult('unreadable')
        : await exec(args, options),
  });
  await recordAndroidSnapshotHelperRelease({
    deviceKey: device.deviceKey,
    packageName: PACKAGE,
    adb: device.provider.exec,
    cause: new Error('release not proven'),
    release: 'unknown',
  });
  return device;
}

test('a touch command prepared while a start recovers a pending release does not force-stop it', async () => {
  const device = await createDeviceWithUnreadableRelease();
  const owner = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  await device.inScope(async () => await prepareAndroidAutomationHelper(ANDROID_EMULATOR));
  await owner;

  assert.equal(forceStops(device.calls), 1, 'only the start recovered the release');
  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
});

test('a capture that meets a pending release behind a start reuses the start, not the record', async () => {
  const device = await createDeviceWithUnreadableRelease();
  const owner = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  await device.daemonCapture();
  await owner;

  assert.equal(forceStops(device.calls), 1, 'the start settled the release at readiness');
  assert.equal(device.spawnArgs.length, 1);
});

test('unusable content from a replaced generation leaves its successor alone', async () => {
  const device = createDevice();
  await runAndroidHelperOperation(async () => {
    await device.capture();
    await stopAndroidSnapshotHelperSession(await device.live());
    // Another operation starts the successor.
    await runAndroidHelperOperation(async () => await device.capture());
    device.calls.length = 0;

    await rejectAndroidHelperContent({
      deviceKey: device.deviceKey,
      adb: device.provider.exec,
      packageName: PACKAGE,
      cause: new Error('unusable content'),
    });
  });

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
  assert.equal(forceStops(device.calls), 0);
});

test('unusable content retires the session or one-shot run that produced it and resets the runtime', async () => {
  const device = createDevice();
  const reject = async () =>
    await rejectAndroidHelperContent({
      deviceKey: device.deviceKey,
      adb: device.provider.exec,
      packageName: PACKAGE,
      cause: new Error('unusable content'),
    });
  await runAndroidHelperOperation(async () => {
    await device.capture();
    device.calls.length = 0;
    await reject();
  });
  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
  // A clean quit is no release for a suspect helper, so the stop resets the runtime as well.
  assert.equal(forceStops(device.calls), 1);

  await runAndroidHelperOperation(async () => {
    await runAndroidHelperOneShot(
      { deviceKey: device.deviceKey, adb: device.provider.exec, command: 'snapshot' },
      async () => {},
    );
    device.calls.length = 0;
    await reject();
  });
  assert.equal(forceStops(device.calls), 1);
});

test('a reset while a capture checks its install keeps that capture from publishing a session', async () => {
  const install = barrier();
  let held = false;
  const device = createDevice({
    wrapExec: (exec) => async (args, options) => {
      if (!held && trustedInstalledSnapshotHelperResult(args)) {
        held = true;
        await install.opened;
      }
      return await exec(args, options);
    },
  });
  const capture = device.daemonCapture();
  await vi.waitFor(() => assert.equal(held, true));

  await resetAndroidSnapshotHelperSessions();
  install.open();
  await capture;

  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
  assert.equal(device.spawnArgs.length, 0);
});

test('a command capture that reused a starting session leaves it to its owner', async () => {
  const device = createDevice({ sessionReadyDelayMs: 100 });
  const owner = device.daemonCapture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  // No session is registered yet, so this command capture expects to release what it uses.
  await device.inScope(async () => await captureAndroidUiHierarchy(ANDROID_EMULATOR));
  await owner;

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
  assert.equal(device.spawnArgs.length, 1);
});

test('a hold releases only the generation it started', async () => {
  const device = createDevice();
  const other = barrier();
  // Registered outside the hold, so this capture runs as another operation.
  const otherCapture = other.opened.then(async () => await device.daemonCapture());

  await holdAndroidSnapshotHelperSessionForOperation(device.deviceKey, async () => {
    other.open();
    await otherCapture;
  });

  assert.ok(await getLiveAndroidSnapshotHelperSession(device.deviceKey));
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
  const options = { ...device.options, ownsHelperSession: false };
  const held = await acquireAndroidSnapshotHelperSession(options, currentInstallCheck());
  assert.ok(held);
  // The listener goes away while the process keeps running, so no exit event marks it dead.
  await new Promise<void>((resolve) => servers[0]!.close(() => resolve()));

  await assert.rejects(captureFromAndroidSnapshotHelperSession(held, options));

  assert.deepEqual(held.session.state, { kind: 'dead', reason: 'exchange-failed' });
  assert.equal(device.processes[0]!.killed, false, 'the owner, not this read, retires it');
});

test('the host-process stop is private to the retirement module', async () => {
  const retirement = await import('../snapshot-helper-retirement.ts');
  assert.equal('stopAndroidSnapshotHelperHostProcess' in retirement, false);
});

test('a touch command always names the generation it holds', () => {
  const unheld = {
    deviceKey: 'android:route-0:emulator-5554',
    action: 'input',
    helper: { packageName: PACKAGE, runner: 'runner' },
    timeoutMs: 1,
  } as const;
  // @ts-expect-error A touch command without a session has no generation to refuse with.
  const command: Parameters<typeof runAndroidSnapshotHelperSessionTouchCommand>[0] = unheld;
  assert.equal('session' in command, false);
});
