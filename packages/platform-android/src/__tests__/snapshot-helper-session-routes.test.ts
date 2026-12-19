// Helper state belongs to the adb route a command takes. Two routes that use the same serial never
// share a session, an install memo, a pending release or an exit probe, a route-less provider keeps
// its state for one operation, and a close reaches only the route its owner holds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeError } from '@agent-device/kernel/errors';
import { afterEach, beforeEach, test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import { ANDROID_EMULATOR as device } from './test-utils/device-fixtures.ts';
import { createAndroidFileHost } from './test-utils/android-file-host.ts';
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
import { bindAndroidAdbHostStub } from '../adb-host.fixtures.ts';
import { currentAndroidHostAdbRoute } from '../adb-provider-scope.ts';
import { prepareAndroidAutomationHelper } from '../automation-helper-artifact.ts';
import { executeAndroidTouchHelperDoubleTap } from '../touch-helper.ts';
import {
  androidAdbForwardsDeviceExitStatus,
  forgetAndroidAdbShellProtocolProbe,
} from '../adb-shell-protocol.ts';
import { createAndroidAdbRoute, serializeAndroidAdbInvocation } from '../adb-transport.ts';
import { pressAndroid } from '../input-actions.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import {
  ensureAndroidSnapshotHelper,
  resetAndroidSnapshotHelperInstallCache,
} from '../snapshot-helper-install.ts';
import {
  recordAndroidSnapshotHelperRelease,
  recoverAndroidSnapshotHelperRetirement,
  getAndroidSnapshotHelperSessionDeviceKey,
  isAndroidHelperStateShared,
} from '../snapshot-helper-retirement.ts';
import {
  closeAndroidAdbRoute,
  getLiveAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
  stopAndroidHostSnapshotHelperSession,
  trackAndroidHelperRouteOperation,
} from '../snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  androidHelperRuntimeProbeResult,
  isAndroidHelperForwardRemoval,
  isAndroidHelperRuntimeProbe,
} from './snapshot-helper-session.fixtures.ts';

beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(resetAndroidSnapshotHelperSessions);

const ok = { exitCode: 0, stdout: '', stderr: '' };
const BASE_APK = `/data/app/${artifact.manifest.packageName}/base.apk`;

/** A lease route that runs helper sessions; every request its session receives is recorded. */
function sessionRoute(options: { teardown?: AndroidAdbExecutor } = {}) {
  const sessionRequests: string[] = [];
  const calls: (readonly string[])[] = [];
  const provider: AndroidAdbProvider = {
    ...createPersistentSnapshotHelperProvider({
      calls,
      spawnArgs: [],
      processes: [],
      sessionRequests,
      sessionCommands: ['input', 'focus', 'snapshot-immediate'],
      sessionInput: () => {},
    }),
    snapshotHelperArtifact: artifact,
    route: createAndroidAdbRoute(options),
  };
  const key = () => getAndroidSnapshotHelperSessionDeviceKey(device, provider);
  return { provider, sessionRequests, calls, key };
}

/** A route with no spawn: its helper commands run one-shot, and every adb call is recorded. */
function shellRoute(options: { route?: boolean; installedBytes?: Buffer } = {}) {
  const calls: (readonly string[])[] = [];
  const provider: AndroidAdbProvider = {
    exec: async (args) => {
      calls.push(args);
      if (options.installedBytes && args[0] === 'pull' && args[1] === BASE_APK && args[2]) {
        fs.writeFileSync(args[2], options.installedBytes);
        return { exitCode: 0, stdout: '1 file pulled\n', stderr: '' };
      }
      return trustedInstalledSnapshotHelperResult(args) ?? ok;
    },
    snapshotHelperArtifact: artifact,
    ...(options.route === false ? {} : { route: createAndroidAdbRoute() }),
  };
  return { provider, calls };
}

async function startSession(route: ReturnType<typeof sessionRoute>): Promise<void> {
  await withAndroidAdbProvider(route.provider, { serial: device.id }, async () => {
    await captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
  });
  assert.ok(await getLiveAndroidSnapshotHelperSession(route.key()));
  route.sessionRequests.length = 0;
}

const joined = (calls: readonly (readonly string[])[]) => calls.map((args) => args.join(' '));

/**
 * A host adb that records each command and answers as a device with the helper installed, so no test
 * reaches a real device.
 */
function bindRecordingHost(): string[] {
  const hostCalls: string[] = [];
  bindAndroidAdbHostStub({
    files: createAndroidFileHost(),
    execAdb: async (invocation) => {
      const argv = serializeAndroidAdbInvocation(invocation);
      hostCalls.push(argv.join(' '));
      const deviceArgs = argv[0] === '-s' ? argv.slice(2) : argv;
      return trustedInstalledSnapshotHelperResult(deviceArgs) ?? ok;
    },
  });
  return hostCalls;
}

for (const marked of [true, false]) {
  test(`a press on a ${marked ? 'lease' : 'route-less'} route taps its own device once and sends nothing to another route's session`, async () => {
    const a = sessionRoute();
    await startSession(a);
    const b = shellRoute({ route: marked });

    await withAndroidAdbProvider(b.provider, { serial: device.id }, async () => {
      await pressAndroid(device, 10, 20);
    });

    assert.deepEqual(
      a.sessionRequests.filter((request) => request.startsWith('input ')),
      [],
    );
    assert.equal(joined(b.calls).filter((call) => call === 'shell input tap 10 20').length, 1);
  });
}

test('a host press leaves a lease route session alone and taps through the host adb', async () => {
  const a = sessionRoute();
  await startSession(a);
  const hostCalls = bindRecordingHost();

  await pressAndroid(device, 10, 20);

  assert.deepEqual(
    a.sessionRequests.filter(
      (request) => request.startsWith('quit ') || request.startsWith('input '),
    ),
    [],
  );
  assert.ok(await getLiveAndroidSnapshotHelperSession(a.key()));
  assert.equal(hostCalls.filter((call) => call.endsWith('shell input tap 10 20')).length, 1);
});

test('resolving the host provider again preserves a warm route verification', async () => {
  const calls = bindRecordingHost();
  for (let i = 0; i < 2; i++) {
    const provider = resolveAndroidAdbProvider(device);
    await ensureAndroidSnapshotHelper({
      adb: provider.exec,
      adbProvider: provider,
      artifact,
      deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device, provider),
    });
  }
  assert.equal(calls.filter((call) => call.includes(' pull ')).length, 1);
});

test.each([false, true])('install stops only its route session, canceled %s', async (cancel) => {
  const controller = new AbortController();
  const a = sessionRoute();
  const b = sessionRoute();
  if (cancel) {
    const exec = a.provider.exec;
    a.provider.exec = async (args, options) => {
      if (args[0] === 'features') return ok;
      if (isAndroidHelperRuntimeProbe(args)) return androidHelperRuntimeProbeResult('occupied');
      return await exec(args, options);
    };
  }
  await startSession(a);
  await startSession(b);
  // Route A's helper was replaced on its device: a new path, and nothing this host verified.
  let replaced = true;
  const replacedExec: AndroidAdbExecutor = async (args, options) => {
    if (replaced && args.join(' ') === `shell pm path ${artifact.manifest.packageName}`) {
      return { exitCode: 0, stdout: 'package:/data/app/replaced/base.apk\n', stderr: '' };
    }
    if (replaced && args.join(' ').includes('dumpsys package')) return ok;
    if (args[0] === 'install') {
      replaced = false;
      if (cancel) controller.abort(new Error('cancel during install'));
      return ok;
    }
    return await a.provider.exec(args, options);
  };

  const run = withAndroidAdbProvider(
    { ...a.provider, exec: replacedExec },
    { serial: device.id },
    async () => {
      await captureAndroidUiHierarchy(device, {
        helperSessionScope: 'daemon-session',
        signal: controller.signal,
      });
    },
  );

  if (cancel) await assert.rejects(run, (error) => error === controller.signal.reason);
  else await run;
  assert.equal(a.sessionRequests.filter((request) => request.startsWith('quit ')).length, 1);
  assert.deepEqual(
    b.sessionRequests.filter((request) => request.startsWith('quit ')),
    [],
  );
  assert.ok(await getLiveAndroidSnapshotHelperSession(b.key()));
  if (cancel)
    await assert.rejects(
      recoverAndroidSnapshotHelperRetirement({ deviceKey: a.key(), adb: a.provider.exec }),
      (error) => normalizeError(error).details?.cause === 'The helper package was replaced.',
    );
});

test('closing one route leaves another route usable, and its owner closes it once', async () => {
  const teardownCalls: (readonly string[])[] = [];
  const a = sessionRoute({
    teardown: async (args) => {
      teardownCalls.push(args);
      return isAndroidHelperRuntimeProbe(args) ? { ...ok, exitCode: 1 } : ok;
    },
  });
  const b = sessionRoute();
  await startSession(a);
  await startSession(b);

  await closeAndroidAdbRoute(b.provider.route!);
  await stopAndroidHostSnapshotHelperSession(device);

  assert.ok(await getLiveAndroidSnapshotHelperSession(a.key()));
  assert.deepEqual(
    a.sessionRequests.filter((request) => request.startsWith('quit ')),
    [],
  );
  assert.equal(b.sessionRequests.filter((request) => request.startsWith('quit ')).length, 1);

  const aKey = a.key();
  const aCallsBeforeClose = a.calls.length;
  await closeAndroidAdbRoute(a.provider.route!);
  await closeAndroidAdbRoute(a.provider.route!);

  assert.equal(a.sessionRequests.filter((request) => request.startsWith('quit ')).length, 1);
  assert.equal(await getLiveAndroidSnapshotHelperSession(aKey), undefined);
  // The close reached the device through the route's teardown transport, not its public one.
  assert.ok(teardownCalls.some((args) => isAndroidHelperForwardRemoval(args)));
  assert.equal(a.calls.length, aCallsBeforeClose);
  // A closed route keeps nothing shared: neither a later command nor one that still holds its key.
  assert.equal(isAndroidHelperStateShared(a.key()), false);
  assert.equal(isAndroidHelperStateShared(aKey), false);
});

test('one route verifying the helper never admits another route that holds different bytes', async () => {
  const a = sessionRoute();
  await startSession(a);
  // Same package, versionCode and base path, but the bytes on route B's device are not the artifact.
  const b = shellRoute({ installedBytes: Buffer.from('not the helper artifact') });

  await withAndroidAdbProvider(b.provider, { serial: device.id }, async () => {
    await captureAndroidUiHierarchy(device).catch(() => undefined);
  });

  const calls = joined(b.calls);
  const launch = calls.findIndex((call) => call.includes(' instrument '));
  const inspect = calls.findIndex((call) => call.startsWith(`pull ${BASE_APK} `));
  const install = calls.findIndex((call) => call.startsWith('install '));
  assert.ok(inspect >= 0, 'route B inspects the installed bytes itself');
  assert.ok(install > inspect, 'route B installs the verified artifact');
  assert.ok(launch < 0 || launch > install, 'no launch runs before the repair');
});

test('an explicit helper transport wins over the scoped provider', async () => {
  const a = sessionRoute();
  await startSession(a);
  const b = shellRoute();

  await withAndroidAdbProvider(a.provider, { serial: device.id }, async () => {
    await captureAndroidUiHierarchy(device, { helperAdb: b.provider }).catch(() => undefined);
  });

  assert.deepEqual(a.sessionRequests, []);
  assert.ok(joined(b.calls).some((call) => call.includes(' instrument ')));
});

test('a route keeps one key through every provider wrapper, and two routes never share one', async () => {
  const a = sessionRoute();
  const wrapped = resolveAndroidAdbProvider(device, a.provider);

  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device, wrapped), a.key());
  assert.equal(
    await withAndroidAdbProvider(a.provider, { serial: device.id }, async () =>
      getAndroidSnapshotHelperSessionDeviceKey(device),
    ),
    a.key(),
  );
  assert.notEqual(sessionRoute().key(), a.key());
  // The host route has a key of its own, and it is not a lease route's.
  const hostKey = getAndroidSnapshotHelperSessionDeviceKey(device);
  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device), hostKey);
  assert.notEqual(hostKey, a.key());
  assert.equal(isAndroidHelperStateShared(hostKey), true);
});

test('pre-canceled automation and touch leave no host route', async () => {
  const target = { ...device, id: 'pre-canceled' };
  const signal = AbortSignal.abort(new Error('already canceled'));
  await assert.rejects(prepareAndroidAutomationHelper(target, signal), signal.reason);
  assert.equal(currentAndroidHostAdbRoute(target.id), undefined);
  await assert.rejects(executeAndroidTouchHelperDoubleTap(target, 1, 2, signal), signal.reason);
  assert.equal(currentAndroidHostAdbRoute(target.id), undefined);
});

test('forgetting a route fences its in-flight shell feature probe', async () => {
  const deviceKey = sessionRoute().key();
  const old = androidAdbForwardsDeviceExitStatus({
    deviceKey,
    adb: async () => ({ ...ok, stdout: 'shell_v2' }),
  });
  forgetAndroidAdbShellProtocolProbe(deviceKey);
  assert.equal(await old, true);
  assert.equal(await androidAdbForwardsDeviceExitStatus({ deviceKey, adb: async () => ok }), false);
});

test('two operations on a route-less provider share nothing and check every launch', async () => {
  const spawnArgs: (readonly string[])[] = [];
  const calls: (readonly string[])[] = [];
  const { route: _route, ...routeless } = createPersistentSnapshotHelperProvider({
    calls,
    spawnArgs,
    processes: [],
    oneShotXml: '<hierarchy rotation="0"><node index="0" bounds="[0,0][10,10]" /></hierarchy>',
  });
  const provider: AndroidAdbProvider = { ...routeless, snapshotHelperArtifact: artifact };

  const keys: string[] = [];
  for (let operation = 0; operation < 2; operation += 1) {
    await withAndroidAdbProvider(provider, { serial: device.id }, async () => {
      keys.push(getAndroidSnapshotHelperSessionDeviceKey(device));
      const start = calls.length;
      await captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
      const operationCalls = joined(calls.slice(start));
      assert.equal(operationCalls.filter((call) => call.startsWith(`pull ${BASE_APK} `)).length, 1);
      assert.equal(operationCalls.filter((call) => call.includes(' instrument ')).length, 1);
    });
  }

  assert.notEqual(keys[0], keys[1]);
  assert.ok(keys.every((key) => !isAndroidHelperStateShared(key)));
  assert.deepEqual(spawnArgs, [], 'no session outlives its operation');
});

test('a pending release and an exit probe stay with the route that recorded them', async () => {
  const a = sessionRoute();
  const aKey = a.key();
  await recordAndroidSnapshotHelperRelease({
    deviceKey: aKey,
    packageName: artifact.manifest.packageName,
    adb: a.provider.exec,
    cause: new Error('release not proven'),
    release: 'unknown',
  });
  const b = shellRoute();
  const hostCalls = bindRecordingHost();

  await withAndroidAdbProvider(b.provider, { serial: device.id }, async () => {
    await captureAndroidUiHierarchy(device).catch(() => undefined);
  });
  // The host has no provider artifact, so the capture names the fixture one, as CI builds no helper.
  await captureAndroidUiHierarchy(device, { helperArtifact: artifact }).catch(() => undefined);

  // A recovery stops the runtime and asks who holds it before the launch it guards. Neither route B
  // nor the host did that for route A's release.
  const beforeLaunch = (calls: readonly string[]) =>
    calls.slice(
      0,
      calls.findIndex((call) => call.includes(' instrument ')),
    );
  const bLaunch = beforeLaunch(joined(b.calls));
  const hostLaunch = beforeLaunch(hostCalls);
  assert.ok(bLaunch.length > 0 && hostLaunch.length > 0, 'both captures reached a launch');
  for (const call of [...bLaunch, ...hostLaunch]) {
    assert.ok(!call.includes(' am force-stop ') && !call.includes(' pidof '), call);
  }

  const noShellV2: AndroidAdbExecutor = async () => ({ ...ok, stdout: 'cmd\n' });
  const shellV2: AndroidAdbExecutor = async () => ({ ...ok, stdout: 'shell_v2\n' });
  assert.equal(
    await androidAdbForwardsDeviceExitStatus({ adb: noShellV2, deviceKey: aKey }),
    false,
  );
  assert.equal(
    await androidAdbForwardsDeviceExitStatus({
      adb: shellV2,
      deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device, b.provider),
    }),
    true,
  );
});

test('a host command for a serial a provider holds is refused, not redirected to the provider', async () => {
  const { excludeAndroidHostSerial } = await import('../adb-failure.ts');
  const { createDeviceAdbExecutor } = await import('../adb-provider-scope.ts');
  const hostCalls = bindRecordingHost();
  const release = excludeAndroidHostSerial(device.id);
  try {
    await assert.rejects(
      createDeviceAdbExecutor(device)(['get-state']),
      (error: { code?: string; details?: Record<string, unknown> }) =>
        error.code === 'DEVICE_IN_USE' &&
        error.details?.reason === 'android-host-serial-held-by-provider' &&
        error.details.serial === device.id,
    );
  } finally {
    release();
  }
  assert.deepEqual(hostCalls, []);
  await createDeviceAdbExecutor(device)(['get-state']);
  assert.equal(hostCalls.length, 1);
});

test('a host close keeps the route while a release on it is unproven, so the next owner recovers it', async () => {
  const hostKey = getAndroidSnapshotHelperSessionDeviceKey(device);
  await recordAndroidSnapshotHelperRelease({
    deviceKey: hostKey,
    packageName: artifact.manifest.packageName,
    adb: async () => ({ exitCode: 1, stdout: '', stderr: 'offline' }),
    cause: new Error('release not proven'),
    release: 'unknown',
  });

  await stopAndroidHostSnapshotHelperSession(device);

  // Same device, same server: the next host command meets the pending release and recovers it.
  assert.equal(getAndroidSnapshotHelperSessionDeviceKey(device), hostKey);
  assert.equal(isAndroidHelperStateShared(hostKey), true);

  await resetAndroidSnapshotHelperSessions();
  const cleanKey = getAndroidSnapshotHelperSessionDeviceKey(device);
  await stopAndroidHostSnapshotHelperSession(device);
  // A close with nothing unproven ends the route: the next owner takes a new one.
  assert.notEqual(getAndroidSnapshotHelperSessionDeviceKey(device), cleanKey);
  assert.equal(isAndroidHelperStateShared(cleanKey), false);
});

test('a host close waits for what still runs on the route, even with a release unproven', async () => {
  const hostKey = getAndroidSnapshotHelperSessionDeviceKey(device);
  await recordAndroidSnapshotHelperRelease({
    deviceKey: hostKey,
    packageName: artifact.manifest.packageName,
    adb: async () => ({ exitCode: 1, stdout: '', stderr: 'offline' }),
    cause: new Error('release not proven'),
    release: 'unknown',
  });
  let finish!: () => void;
  const running = trackAndroidHelperRouteOperation(
    hostKey,
    async () =>
      await new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  let closed = false;
  const closing = stopAndroidHostSnapshotHelperSession(device).then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(closed, false, 'the close stopped nothing while a command still used the route');
  finish();
  await Promise.all([running, closing]);
  assert.equal(closed, true);
});
