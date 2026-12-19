// A helper session generation is a held object: every launch, stop and recovery on a device is
// decided in that device's turn, so a command that lost its generation never reaches the next one.
import assert from 'node:assert/strict';
import type net from 'node:net';
import { isUnreadableCaptureContentError } from '@agent-device/contracts/android-snapshot-quality';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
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
  stopAndroidHostSnapshotHelperSession,
  trackAndroidHelperRouteOperation,
  type AndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import { isAndroidSnapshotHelperNotCurrentError } from '../snapshot-helper-install.ts';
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
  androidSystemWindowOnlyXml,
  isAndroidHelperForwardRemoval,
  isAndroidHelperRuntimeForceStop,
  isAndroidHelperRuntimeProbe,
  type PersistentSnapshotHelperProviderOptions,
} from './snapshot-helper-session.fixtures.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import {
  executeAndroidTouchHelperDoubleTap,
  readAndroidTouchHelperViewportReading,
} from '../touch-helper.ts';
import { prepareAndroidAutomationHelper } from '../automation-helper-artifact.ts';
import {
  withAndroidAdbProvider,
  type AndroidAdbExecutor,
  type AndroidAdbProvider,
} from '../adb-executor.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact,
  currentInstallCheck,
  helperBuilds,
  newerHelper as otherBuild,
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';

beforeEach(resetAndroidSnapshotHelperSessions);
afterEach(resetAndroidSnapshotHelperSessions);

const revoked = {
  details: { reason: 'android-snapshot-helper-admission-revoked', dispatched: 'no' },
};
const closedRoute = {
  details: { reason: 'android-snapshot-helper-route-closed', dispatched: 'no' },
};
const PACKAGE = artifact.manifest.packageName;
let deviceSequence = 0;

function barrier() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function stalledCall(matches?: (args: readonly string[]) => boolean, shellProtocolV2 = true) {
  const entered = barrier();
  const gate = barrier();
  let signal: AbortSignal | undefined;
  const wait = () => {
    entered.open();
    return gate.opened;
  };
  const wrapExec =
    (exec: AndroidAdbExecutor): AndroidAdbExecutor =>
    async (args, options) => {
      if (!shellProtocolV2 && args[0] === 'features')
        return { exitCode: 0, stdout: '', stderr: '' };
      if (matches?.(args)) {
        signal = options?.signal;
        await wait();
      }
      return await exec(args, options);
    };
  return { ...gate, entered: entered.opened, wait, wrapExec, signal: () => signal };
}

async function atTeardownDeadline(
  close: () => Promise<void>,
  beforeDeadline?: () => Promise<void>,
  timeoutMs = 10_000,
) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const closing = close();
    await beforeDeadline?.();
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await closing;
  } finally {
    vi.useRealTimers();
  }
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
    gesture: () => inScope(() => executeAndroidTouchHelperDoubleTap(ANDROID_EMULATOR, 1, 2)),
    gestures: () => sessionRequests.filter((frame) => frame.startsWith('gesture ')),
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

test.each(['reset', 'close'])('a start finishing after %s stays unpublished', async (action) => {
  const device = createDevice({ sessionReadyDelayMs: 100 });
  const capture = device.capture();
  await vi.waitFor(() => assert.equal(device.spawnArgs.length, 1));

  const rejected = assert.rejects(capture, action === 'reset' ? revoked : closedRoute);
  if (action === 'reset') await resetAndroidSnapshotHelperSessions();
  else await closeAndroidAdbRoute(device.provider.route!);
  await rejected;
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

  await atTeardownDeadline(() => closeAndroidAdbRoute(device.provider.route!));
  assert.equal(device.spawnArgs.length, 0, 'the cutoff leaves the stalled turn fenced');
  forward.open();

  await assert.rejects(capture, closedRoute);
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

  try {
    await atTeardownDeadline(() => closeAndroidAdbRoute(device.provider.route!), undefined, 8_000);
  } finally {
    operation.open();
    await running;
  }

  assert.equal(await getLiveAndroidSnapshotHelperSession(device.deviceKey), undefined);
  assert.equal(session.state.kind, 'stopping');
  assert.ok(device.sessionRequests.some((request) => request.startsWith('quit ')));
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

for (const command of ['snapshot', 'viewport', 'viewport fallback'] as const) {
  test(`reset during ${command} preparation revokes both launch paths`, async () => {
    let reset: Promise<void> | undefined;
    let failed = false;
    const device = createDevice({
      wrapExec: (exec) => async (args, options) => {
        if (
          (command !== 'viewport fallback' || failed) &&
          trustedInstalledSnapshotHelperResult(args)
        ) {
          reset ??= resetAndroidSnapshotHelperSessions();
        }
        return await exec(args, options);
      },
    });
    if (command === 'viewport fallback') {
      device.provider.spawn = () => {
        failed = true;
        const process = new FakeAndroidProcess();
        setImmediate(() => process.emitExit(1, null));
        return process;
      };
    }
    const scope = { helperSessionScope: 'daemon-session' } as const;
    const read =
      command === 'snapshot'
        ? device.daemonCapture()
        : device.inScope(() => readAndroidTouchHelperViewportReading(ANDROID_EMULATOR, scope));
    await assert.rejects(read, revoked);
    assert.ok(reset);
    assert.equal(failed, command === 'viewport fallback');
    await reset;
    assert.equal(device.spawnArgs.length + oneShotLaunches(device.calls), 0);
    assert.equal(forceStops(device.calls), failed ? 1 : 0);
  });
}

for (const timing of ['mid-read', 'between attempts']) {
  test.each([false, true])(`${timing} replacement, build changed %s`, async (replaceBuild) => {
    const builds = helperBuilds();
    const device = createDevice({
      wrapExec: builds.wrapExec,
      sessionXml: (_, read) =>
        read > 1
          ? androidSystemWindowOnlyXml()
          : '<hierarchy><node text="ready" bounds="[0,0][10,10]" /></hierarchy>',
    });
    await device.daemonCapture();
    const midRead = timing === 'mid-read';
    if (midRead) device.stallNextRead();
    const read = device.daemonCapture().catch((error: unknown) => error);
    await vi.waitFor(() => assert.equal(device.reads(), 2));
    let successor = midRead ? await replaceGeneration(device) : await device.live();
    if (midRead) device.dropConnections();
    await vi.waitFor(() => assert.equal(successor.capturedCount, 2));
    if (replaceBuild) {
      device.provider.snapshotHelperArtifact = otherBuild;
      await device.daemonCapture();
      successor = await device.live();
      assert.deepEqual(builds.mutations.splice(0), ['install']);
    } else if (!midRead) successor = await replaceGeneration(device);
    const stops = forceStops(device.calls);
    const error = await read;
    assert.deepEqual(builds.mutations, []);
    if (replaceBuild) assert.ok(isAndroidSnapshotHelperNotCurrentError(error));
    else {
      assert.ok(isUnreadableCaptureContentError(error));
      assert.ok(device.reads() >= 5);
    }
    assert.equal(await device.live(), successor);
    assert.equal(forceStops(device.calls), stops);
    assert.equal(oneShotLaunches(device.calls), 0);
  });
}

test('host replacement during lazy touch preparation refuses the old route', async () => {
  const key = () => getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR);
  const original = key();
  const tap = executeAndroidTouchHelperDoubleTap(ANDROID_EMULATOR, 1, 2);
  const viewport = readAndroidTouchHelperViewportReading(ANDROID_EMULATOR);
  await stopAndroidHostSnapshotHelperSession(ANDROID_EMULATOR);
  assert.notEqual(key(), original);
  await Promise.all([assert.rejects(tap, closedRoute), assert.rejects(viewport, closedRoute)]);
});

test('reset during failed capture retirement keeps the successor eligible', async () => {
  let reset: Promise<void> | undefined;
  const device = createDevice({
    wrapExec: (exec) => async (args, options) => {
      if (isAndroidHelperRuntimeForceStop(args)) reset ??= resetAndroidSnapshotHelperSessions();
      return await exec(args, options);
    },
  });
  await device.capture();
  await retireFailedAndroidSnapshotHelperSession({
    session: await device.live(),
    command: 'snapshot',
    failedAfterMs: 10,
    fallbackBudgetMs: 10_000,
    reusedSessionTimedOut: true,
    cause: new Error('timeout'),
  });
  assert.ok(reset);
  await reset;
  assert.ok(await device.capture());
  assert.equal(device.spawnArgs.length, 2);
});

for (const timing of ['before probe', 'during probe']) {
  test(`reset ${timing} isolates shell_v2 evidence from the next session`, async () => {
    let probes = 0;
    let reset: Promise<void> | undefined;
    const device = createDevice({
      wrapExec: (exec) => async (args, options) => {
        if (args[0] !== 'features') return await exec(args, options);
        if (++probes === 1 && timing === 'during probe')
          reset = resetAndroidSnapshotHelperSessions();
        return { exitCode: 0, stdout: probes === 1 ? 'shell_v2' : '', stderr: '' };
      },
    });
    await device.capture();
    if (timing === 'before probe') reset = resetAndroidSnapshotHelperSessions();
    else await stopAndroidSnapshotHelperSession(await device.live());
    await reset;
    await device.capture();
    await stopAndroidSnapshotHelperSession(await device.live());
    assert.equal(probes, 2);
    assert.equal(forceStops(device.calls), 1);
  });
}

for (const [phase, stall, expected] of [
  ['current', 'dumpsys', []],
  ['inspection', 'dumpsys', []],
  ['install', 'install', ['install', 'uninstall', 'install']],
  ['failure', 'install', ['install']],
  ['signature', 'install', ['install']],
  ['uninstall', 'uninstall', ['install', 'uninstall', 'install']],
] as const) {
  test(`reset during gesture ${phase} protects the next helper`, async () => {
    const gate = stalledCall();
    let replacing = false;
    let inspectedMissing = false;
    const builds = helperBuilds(async (args, installed) => {
      if (!replacing) {
        if (!installed && args.includes('dumpsys')) inspectedMissing = true;
        return;
      }
      if (args.includes(stall)) await gate.wait();
      if (args[0] === 'install' && phase !== 'install')
        return phase === 'failure' ? 'error' : 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]';
    });
    const device = createDevice({ wrapExec: builds.wrapExec });
    if (phase === 'failure' || phase === 'install') await device.daemonCapture();
    const launches = device.spawnArgs.length;
    replacing = true;
    if (phase !== 'current') device.provider.snapshotHelperArtifact = otherBuild;
    const gesture = device.gesture();
    await gate.entered;
    await atTeardownDeadline(resetAndroidSnapshotHelperSessions);
    replacing = false;
    device.provider.snapshotHelperArtifact = artifact;
    const next = device.daemonCapture();
    await new Promise((resolve) => setImmediate(resolve));
    const pending = device.spawnArgs.length;
    gate.open();
    await Promise.all([assert.rejects(gesture, revoked), next]);
    assert.equal(pending, launches);
    assert.equal(builds.installed(), artifact);
    assert.equal(device.spawnArgs.length, launches + 1);
    assert.deepEqual(device.gestures(), []);
    assert.equal(inspectedMissing, phase === 'uninstall');
    assert.deepEqual(builds.mutations, expected);
  });
}

test('reset during handshake prevents a gesture write', async () => {
  const servers: net.Server[] = [];
  const device = createDevice({ servers });
  await device.daemonCapture();
  let reset: Promise<void> | undefined;
  servers[0]!.once('connection', () => {
    reset = resetAndroidSnapshotHelperSessions();
  });
  await assert.rejects(device.gesture(), revoked);
  await reset;
  assert.deepEqual(device.gestures(), []);
});

for (const phase of ['one-shot', 'force-stop'] as const) {
  test(`host close keeps a replacement behind a stalled ${phase}`, async () => {
    const gate = stalledCall(isAndroidHelperRuntimeForceStop);
    const device = createDevice({ wrapExec: gate.wrapExec });
    const key = () => getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR);
    const deviceKey = key();
    const capture = () =>
      captureAndroidSnapshotWithHelperSession(
        { ...device.options, deviceKey: key() },
        currentInstallCheck(),
      );
    if (phase === 'force-stop') await capture();
    const session = await getLiveAndroidSnapshotHelperSession(deviceKey);
    assert.equal(Boolean(session), phase === 'force-stop');
    const drain = barrier();
    const running = session
      ? trackAndroidHelperRouteOperation(deviceKey, () => drain.opened)
      : runAndroidHelperOneShot(
          { deviceKey, adb: device.provider.exec, command: 'snapshot' },
          async (check) => {
            await gate.wait();
            assert.throws(check, closedRoute);
          },
        );
    if (!session) await gate.entered;
    let stop: Promise<boolean> | undefined;
    try {
      await atTeardownDeadline(
        () => stopAndroidHostSnapshotHelperSession(ANDROID_EMULATOR),
        async () => {
          if (session) stop = stopAndroidSnapshotHelperSession(session, { force: true });
          await gate.entered;
          drain.open();
        },
      );
      assert.equal(key(), deviceKey);
      const replacement = capture();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(device.spawnArgs.length, session ? 1 : 0);
      gate.open();
      await Promise.all([stop, running, replacement]);
      assert.equal(device.spawnArgs.length, session ? 2 : 1);
    } finally {
      gate.open();
      await stopAndroidHostSnapshotHelperSession(ANDROID_EMULATOR);
    }
    assert.notEqual(key(), deviceKey);
  });
}

for (const action of ['reset', 'close'] as const) {
  test(`${action} bounds a stop whose transport ignores abort`, async () => {
    const gate = stalledCall(
      action === 'reset' ? isAndroidHelperForwardRemoval : isAndroidHelperRuntimeProbe,
      action === 'reset',
    );
    const stuck = createDevice({ wrapExec: gate.wrapExec });
    await stuck.capture();
    const healthy = createDevice();
    let running: Promise<void> | undefined;
    if (action === 'reset') {
      const { deviceKey, adb } = createDevice().options;
      running = runAndroidHelperOneShot({ deviceKey, adb, command: 'snapshot' }, async (check) => {
        await gate.opened;
        check();
      });
      await healthy.capture();
    }
    const healthySession = running && (await healthy.live());
    try {
      await withDiagnosticsScope({}, async () => {
        await atTeardownDeadline(
          () =>
            action === 'reset'
              ? resetAndroidSnapshotHelperSessions()
              : closeAndroidAdbRoute(stuck.provider.route!),
          async () => {
            await gate.entered;
            if (healthySession) {
              await healthySession.processRecord.closed;
              assert.equal(healthySession.process.exitCode, 0);
            }
          },
        );
        assert.equal(
          countDiagnosticEventsByPhase(['android_snapshot_helper_release_uncertain']),
          running ? 2 : 1,
        );
      });
      assert.equal(gate.signal()?.aborted, true);
      assert.equal(await getLiveAndroidSnapshotHelperSession(healthy.deviceKey), undefined);
    } finally {
      gate.open();
      if (running) await assert.rejects(running, revoked);
    }
  });
}

test('reset preserves a successor hold and pending release published while it drains', async () => {
  const prior = createDevice();
  const next = createDevice();
  const gate = barrier();
  await prior.capture();
  const old = trackAndroidHelperRouteOperation(prior.deviceKey, () => gate.opened);
  const reset = resetAndroidSnapshotHelperSessions();
  await holdAndroidSnapshotHelperSessionForOperation(next.deviceKey, async () => {
    await next.daemonCapture();
    await recordAndroidSnapshotHelperRelease({
      ...prior.options,
      packageName: PACKAGE,
      cause: 'offline',
      release: 'unknown',
    });
    gate.open();
    await Promise.all([old, reset]);
    assert.ok(await next.live());
  });
  assert.equal(await getLiveAndroidSnapshotHelperSession(next.deviceKey), undefined);
  await prior.capture();
  assert.equal(forceStops(prior.calls), 1);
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
