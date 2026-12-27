// Every launch of helper instrumentation awaits the command's install check: a session start and a
// one-shot run both refuse to start the helper when the check fails, and a failed start makes the
// next launch check again.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';

vi.mock('../adb.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adb.ts')>();
  return { ...actual, sleep: vi.fn(async () => {}) };
});

import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  androidAdbResultError,
  resolveAndroidAdbExecutor,
  resolveScopedAndroidAdbExecutor,
  withAndroidAdbProvider,
} from '../adb-executor.ts';
import { createAndroidAdbRoute } from '../adb-transport.ts';
import { executeAndroidTouchHelperDoubleTap } from '../touch-helper.ts';
import { androidTouchHelperResultRecord } from './touch-helper.fixtures.ts';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from '../snapshot-helper-retirement.ts';
import { snapshotAndroid } from '../snapshot.ts';
import { captureAndroidSnapshotWithHelper } from '../snapshot-helper-capture.ts';
import {
  createAndroidHelperInstallStep,
  createAndroidSnapshotHelperInstallCheck,
  ensureAndroidSnapshotHelper,
  isAndroidSnapshotHelperNotCurrentError,
  resetAndroidSnapshotHelperInstallCache,
} from '../snapshot-helper-install.ts';
import { captureAndroidSnapshotWithHelperSession } from '../snapshot-helper-session.ts';
import {
  acquireAndroidSnapshotHelperSession,
  getLiveAndroidSnapshotHelperSession,
  stopAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
} from '../snapshot-helper-session-lifecycle.ts';
import type { AndroidAdbExecutor, AndroidAdbProvider } from '../adb-executor.ts';
import type { AndroidSnapshotHelperInstallResult } from '../snapshot-helper-types.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact,
  createAndroidSnapshotHelperExecutor,
  helperBuilds,
  newerHelper,
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';
import {
  androidSystemWindowOnlyXml,
  androidHelperRuntimeProbeResult,
  isAndroidHelperRuntimeProbe,
  isAndroidHelperForwardRemoval,
  readAndroidSessionLaunch,
  sessionReadyRecord,
  isAndroidHelperRuntimeForceStop,
  createPersistentSnapshotHelperProvider,
  FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import { bindAndroidAdbTestHost } from './test-utils/android-host-test-setup.ts';

bindAndroidAdbTestHost();
beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(resetAndroidSnapshotHelperSessions);

const DEVICE_KEY = 'android:emulator-install-check';

/** The typed detail the install step sets on every failure of the helper install. */
function isInstallFailure(error: unknown): boolean {
  return (
    (error as { details?: Record<string, unknown> } | undefined)?.details
      ?.androidSnapshotHelperInstallFailure === true
  );
}

/** The device has no helper and rejects the install, as an adb or OEM policy refusal does. */
function refusedInstallCheck() {
  const rejectingDevice: AndroidAdbExecutor = async (args) =>
    args[0] === 'install'
      ? { exitCode: 1, stdout: '', stderr: 'Failure [INSTALL_FAILED_USER_RESTRICTED]' }
      : { exitCode: 0, stdout: '', stderr: '' };
  return createAndroidSnapshotHelperInstallCheck(
    async () =>
      await ensureAndroidSnapshotHelper({
        adb: rejectingDevice,
        artifact,
        deviceKey: DEVICE_KEY,
      }),
  );
}

function countedCurrentInstallCheck() {
  let runs = 0;
  const check = createAndroidSnapshotHelperInstallCheck(async () => {
    runs += 1;
    return {
      packageName: artifact.manifest.packageName,
      versionCode: artifact.manifest.versionCode,
      installed: false,
      reason: 'current',
    } satisfies AndroidSnapshotHelperInstallResult;
  });
  return { check, runs: () => runs };
}

test('a session start whose install check fails launches no helper', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createPersistentSnapshotHelperProvider({ calls, spawnArgs, processes: [] });

  await assert.rejects(
    captureAndroidSnapshotWithHelperSession(
      { adb: provider.exec, adbProvider: provider, deviceKey: DEVICE_KEY },
      refusedInstallCheck(),
    ),
    isInstallFailure,
  );

  assert.equal(spawnArgs.length, 0);
  assert.equal(
    calls.some((args) => args[0] === 'forward'),
    false,
  );
});

test('a one-shot capture whose install check fails runs no instrumentation', async () => {
  const instrumentations: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = createAndroidSnapshotHelperExecutor({
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    captureXml: () => {
      instrumentations.push(['instrument']);
      return '<hierarchy><node text="captured" /></hierarchy>';
    },
  });

  await assert.rejects(
    captureAndroidSnapshotWithHelper({ adb, deviceKey: DEVICE_KEY }, refusedInstallCheck()),
    isInstallFailure,
  );

  assert.equal(instrumentations.length, 0);
});

test('a failed session start makes the next launch check the install again', async () => {
  const exec: AndroidAdbExecutor = async () => ({ exitCode: 0, stdout: '', stderr: '' });
  const provider = {
    exec,
    spawn: () => {
      // The helper ends before it reports readiness, so the start fails.
      const process = new FakeAndroidProcess();
      setImmediate(() => process.emitExit(1, null));
      return process;
    },
  } as unknown as AndroidAdbProvider;
  const { check, runs } = countedCurrentInstallCheck();

  const acquired = await acquireAndroidSnapshotHelperSession(
    { adb: exec, adbProvider: provider, deviceKey: DEVICE_KEY, commandTimeoutMs: 5_000 },
    check,
  );
  assert.equal(acquired, undefined);
  assert.equal(runs(), 1);

  await check.ensure();
  assert.equal(runs(), 2);
});

function installStep(
  provider: AndroidAdbProvider | AndroidAdbExecutor,
  build = artifact,
  currentOnly = false,
) {
  const local = typeof provider === 'function';
  return createAndroidHelperInstallStep({
    adb: local ? provider : provider.exec,
    adbProvider: local ? undefined : provider,
    artifact: build,
    deviceKey: getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, provider),
    command: 'snapshot',
    installPolicy: currentOnly ? 'current-only' : 'missing-or-outdated',
  });
}

const startsOrStopsHelper = (args: readonly string[]) =>
  args.includes('instrument') || isAndroidHelperRuntimeForceStop(args);

function recordingProvider(outcome?: string) {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createPersistentSnapshotHelperProvider({ calls, spawnArgs, processes });
  if (outcome === 'one-shot') provider.spawn = undefined;
  if (outcome === 'route-less') provider.route = undefined;
  const capture = (helperArtifact = artifact) =>
    snapshotAndroid(ANDROID_EMULATOR, {
      helperAdb: provider,
      helperArtifact,
      helperSessionScope: 'daemon-session',
      transient: outcome === 'current-only' ? { settleBy: Date.now() + 60_000 } : undefined,
    });
  return { calls, spawnArgs, processes, provider, capture };
}

for (const outcome of [
  'success',
  'failure',
  'inspection',
  'current-only',
  'one-shot',
  'route-less',
]) {
  test(`build changes between verification and launch: ${outcome}`, async () => {
    const { calls, spawnArgs, provider, capture } = recordingProvider(outcome);
    const inspectionFailure = androidAdbResultError('inspection failed', {
      exitCode: 1,
      stdout: '',
      stderr: 'error: device offline',
    });
    let inspections = 0;
    let replacement: Promise<AndroidSnapshotHelperInstallResult> | undefined;
    const builds = helperBuilds(async (args, installed) => {
      if (args.includes('dumpsys')) inspections++;
      if (installed === artifact) return;
      if (outcome === 'inspection' && args.includes('dumpsys')) throw inspectionFailure;
      if (args[0] === 'install' && outcome !== 'success')
        return 'Failure [INSTALL_FAILED_USER_RESTRICTED]';
    });
    const exec = builds.wrapExec(provider.exec);
    provider.exec = async (args, options) => {
      const result = await exec(args, options);
      // The old APK has been pulled, and another build lands before the launch. The check and the
      // launch share one turn, so only a replacement outside the route's queue can land there.
      if (args[0] === 'pull' && !replacement) {
        replacement = ensureAndroidSnapshotHelper({
          adb: provider.exec,
          adbProvider: provider,
          artifact: newerHelper,
        });
        await replacement;
      }
      return result;
    };
    const run = capture();
    if (outcome === 'success') {
      await run;
      assert.equal(builds.installed(), artifact);
      assert.equal(spawnArgs.length, 1);
    } else {
      if (outcome === 'current-only')
        await assert.rejects(run, isAndroidSnapshotHelperNotCurrentError);
      else if (outcome === 'inspection')
        await assert.rejects(run, { code: 'COMMAND_FAILED', cause: inspectionFailure });
      else await assert.rejects(run, isInstallFailure);
      assert.deepEqual(
        builds.mutations,
        outcome === 'inspection' || outcome === 'current-only'
          ? ['install']
          : ['install', 'uninstall', 'install'],
      );
      assert.equal(spawnArgs.length, 0);
      assert.equal(calls.some(startsOrStopsHelper), false);
    }
    assert.ok((await replacement)?.installed);
    if (outcome === 'route-less')
      assert.equal(inspections, 3, 'recheck the overlapping replacement');
    if (builds.mutations.includes('uninstall'))
      assert.equal(builds.installed(), outcome === 'success' ? artifact : undefined);
  });
}

test('a route-less launch refuses a build replaced after verification but before dispatch', async () => {
  const builds = helperBuilds();
  const adb = builds.wrapExec(async () => assert.fail('stale instrumentation'));
  const check = installStep(adb);
  const launch = await check.forLaunch(adb);
  await ensureAndroidSnapshotHelper({ adb, artifact: newerHelper });
  await assert.rejects(
    async () => launch(['shell', 'am', 'instrument']),
    isAndroidSnapshotHelperNotCurrentError,
  );
  assert.equal(check.failed(), true);
  assert.equal(builds.installed(), newerHelper);
});

test.each([
  ['install', 1, 'direct'],
  ['uninstall', 2, 'direct'],
  ['retry', 3, 'direct'],
  ['install', 1, 'routed'],
  ['install', 1, 'scoped'],
  ['install', 1, 'explicit'],
  ['install', 1, 'repeated'],
] as const)(
  'a pending %s reply (call %i, %s executor) fences an older pull and a competing install',
  async (phase, pendingCall, path) => {
    const changed = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const mutations: string[] = [];
    let installed: typeof artifact | undefined = artifact;
    const unexpected: (readonly string[])[] = [];
    let replacement: Promise<unknown> | undefined;
    const ok = { exitCode: 0, stdout: '', stderr: '' };
    const mutate = async (action: 'install' | 'uninstall') => {
      mutations.push(action);
      if (mutations.length === 1 && phase !== 'install')
        return { ...ok, exitCode: 1, stderr: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]' };
      installed = action === 'install' ? newerHelper : undefined;
      if (mutations.length === pendingCall) {
        changed.resolve();
        await reply.promise;
      }
      return ok;
    };
    const adb: AndroidAdbExecutor = async (args) => {
      if (args.includes('gesture'))
        return { ...ok, stdout: androidTouchHelperResultRecord({ ok: 'true' }) };
      if (startsOrStopsHelper(args)) unexpected.push(args);
      if (args[0] === 'install' || args[0] === 'uninstall') return mutate(args[0]);
      const result = installed && trustedInstalledSnapshotHelperResult(args, installed);
      if (args[0] === 'pull' && !replacement) {
        replacement = executeAndroidTouchHelperDoubleTap(ANDROID_EMULATOR, 1, 2);
        await changed.promise;
      }
      return result ?? ok;
    };
    try {
      await assert.rejects(
        withAndroidAdbProvider(
          {
            exec: adb,
            snapshotHelperArtifact: newerHelper,
            route: path === 'routed' || path === 'direct' ? undefined : createAndroidAdbRoute(),
          },
          { serial: ANDROID_EMULATOR.id },
          async () => {
            const scoped = resolveScopedAndroidAdbExecutor(ANDROID_EMULATOR);
            assert.ok(scoped);
            const executors = {
              routed: { exec: adb, route: createAndroidAdbRoute() },
              direct: adb,
              scoped,
              explicit: resolveAndroidAdbExecutor(ANDROID_EMULATOR, adb),
              repeated: resolveAndroidAdbExecutor(ANDROID_EMULATOR, scoped),
            };
            return snapshotAndroid(ANDROID_EMULATOR, {
              helperAdb: executors[path],
              helperArtifact: artifact,
            });
          },
        ),
        isAndroidSnapshotHelperNotCurrentError,
      );
      await assert.rejects(
        ensureAndroidSnapshotHelper({ adb, artifact }),
        isAndroidSnapshotHelperNotCurrentError,
      );
      assert.deepEqual(unexpected, []);
    } finally {
      reply.resolve();
      await replacement;
    }
    assert.deepEqual(
      mutations,
      phase === 'install' ? ['install'] : ['install', 'uninstall', 'install'],
    );
    assert.equal(
      (await ensureAndroidSnapshotHelper({ adb, artifact: newerHelper })).reason,
      'current',
    );
  },
);

// Expected launches and package stops before the successor acquires the route.
test.each([
  ['checked', 0, 0],
  ['warm', 0, 0],
  ['path', 0, 0],
  ['forward', 0, 0],
  ['ready', 1, 0],
  ['published', 1, 0],
  ['pending', 1, 1],
] as const)(
  'a bare replacement invalidates routed verification (%s)',
  async (phase, launches, expectedStops) => {
    const { calls, spawnArgs, processes, provider, capture } = recordingProvider();
    const builds = helperBuilds();
    const exec = builds.wrapExec(provider.exec);
    const spawn = provider.spawn;
    const key = getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR, provider);
    const replace = () =>
      withAndroidAdbProvider(
        { exec: provider.exec, snapshotHelperArtifact: newerHelper },
        { serial: ANDROID_EMULATOR.id },
        () => executeAndroidTouchHelperDoubleTap(ANDROID_EMULATOR, 1, 2),
      );
    let armed = false;
    provider.exec = async (args, options) => {
      if (isAndroidHelperRuntimeProbe(args)) return androidHelperRuntimeProbeResult('occupied');
      if (args.includes('gesture'))
        return { exitCode: 0, stdout: androidTouchHelperResultRecord({ ok: 'true' }), stderr: '' };
      const result = await exec(args, options);
      if (armed && (phase === 'path' ? args.includes('path') : args[0] === 'forward')) {
        armed = false;
        await replace();
      }
      return result;
    };
    const step = () => installStep(provider, artifact, true);
    const prepared = step();
    await prepared.prepare();
    const published = phase === 'published' || phase === 'pending';
    if (published) await capture();
    if (phase === 'pending') {
      const session = await getLiveAndroidSnapshotHelperSession(key);
      assert.ok(session);
      await stopAndroidSnapshotHelperSession(session, { force: true });
    }
    const stops = () => calls.filter(isAndroidHelperRuntimeForceStop).length;
    assert.equal(stops(), expectedStops);
    armed = phase === 'path' || phase === 'forward';
    if (phase === 'ready') {
      provider.spawn = (args) => {
        spawnArgs.push(args);
        const child = new FakeAndroidProcess();
        processes.push(child);
        child.onKill = () => child.emitExit(0, null);
        void replace().then(() =>
          child.stdout.write(
            sessionReadyRecord(readAndroidSessionLaunch(args), 'snapshot-immediate'),
          ),
        );
        return child;
      };
    } else if (!armed) await replace();
    if (published) assert.equal(await getLiveAndroidSnapshotHelperSession(key), undefined);
    const launch =
      phase === 'forward' || phase === 'ready'
        ? capture()
        : phase === 'checked'
          ? prepared.ensure()
          : step().prepare();
    await assert.rejects(launch, isAndroidSnapshotHelperNotCurrentError);
    assert.equal(spawnArgs.length, launches);
    assert.deepEqual(builds.mutations, ['install']);
    await assert.rejects(step().prepare(), isAndroidSnapshotHelperNotCurrentError);
    if (launches) {
      assert.equal(processes[0]?.killed, true);
      assert.equal(calls.filter(isAndroidHelperForwardRemoval).length, 1);
      provider.spawn = spawn;
      await capture(newerHelper);
      assert.equal(spawnArgs.length, 2);
    }
    assert.equal(stops(), expectedStops);
  },
);

test.each([true, false])(
  'overlapping route-less replacements on the same executor: %s',
  async (same) => {
    const builds = helperBuilds();
    const fallback = createAndroidSnapshotHelperExecutor({
      exec: async () => assert.fail('unexpected reset'),
      captureXml: () => '<hierarchy><node text="ok" bounds="[0,0][10,10]" /></hierarchy>',
    });
    const exec = builds.wrapExec(fallback);
    const other = helperBuilds().wrapExec(fallback);
    let inspections = 0;
    let replacing = false;
    const adb: AndroidAdbExecutor = async (args, options) => {
      const result = await exec(args, options);
      if (!replacing && args.includes('dumpsys')) {
        inspections++;
        replacing = true;
        await ensureAndroidSnapshotHelper({
          adb: same ? adb : other,
          artifact: inspections === 1 ? newerHelper : artifact,
        });
        replacing = false;
      }
      return result;
    };
    const capture = snapshotAndroid(ANDROID_EMULATOR, { helperAdb: adb, helperArtifact: artifact });
    if (same) await assert.rejects(capture, isAndroidSnapshotHelperNotCurrentError);
    else await capture;
    assert.equal(inspections, same ? 2 : 1);
    assert.deepEqual(builds.mutations, same ? ['install', 'uninstall', 'install'] : []);
  },
);

test('a capture that installs the helper keeps that session across a content re-capture', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-install-recapture',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const spawnArgs: (readonly string[])[] = [];
  const installs: (readonly string[])[] = [];
  let helperInstalled = false;
  const probes: string[] = [];
  const persistent = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs,
    processes: [],
    // The first capture sees only system windows, so the capture tries again on the same helper.
    sessionXml: (_sessionIndex, captureCount) =>
      captureCount === 1
        ? androidSystemWindowOnlyXml()
        : '<hierarchy><node package="com.example" text="ready" bounds="[0,0][10,10]" /></hierarchy>',
  });
  const provider: AndroidAdbProvider = {
    ...persistent,
    // The device starts without the helper; the first install check installs it.
    exec: async (args, options) => {
      if (args[0] === 'pull') probes.push('pull');
      if (args.includes('path')) probes.push('path');
      const command = args.join(' ');
      if (args[0] === 'install') {
        installs.push(args);
        helperInstalled = true;
        return { exitCode: 0, stdout: 'Success', stderr: '' };
      }
      if (!helperInstalled && command.includes(artifact.manifest.packageName)) {
        if (command.includes('dumpsys package')) return { exitCode: 0, stdout: '', stderr: '' };
        if (command.includes('pm path')) return { exitCode: 1, stdout: '', stderr: '' };
      }
      return await persistent.exec(args, options);
    },
  };

  const result = await snapshotAndroid(device, {
    helperAdb: provider,
    helperArtifact: artifact,
    helperSessionScope: 'daemon-session',
  });

  assert.equal(installs.length, 1);
  // The install stopped nothing the re-capture needed: one helper served both captures.
  assert.equal(spawnArgs.length, 1);
  assert.equal(result.androidSnapshot.helperSessionReused, true);
  // The capture that answered met the helper the first attempt installed.
  assert.equal(result.androidSnapshot.installReason, 'current');
  assert.deepEqual(probes, []);

  // Only the next command verifies the installed APK. Later commands can use its path.
  const verify = () =>
    ensureAndroidSnapshotHelper({
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device, provider),
      artifact,
    });
  await verify();
  assert.deepEqual(probes.splice(0), ['path', 'pull']);
  await verify();
  assert.deepEqual(probes, ['path']);
});
