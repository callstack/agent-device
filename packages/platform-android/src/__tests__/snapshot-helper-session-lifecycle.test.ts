import {
  resolveAndroidSnapshotHelperSessionBudgetMs,
  resolveAndroidSnapshotHelperSessionCaptureOptions,
} from '../snapshot-helper-capture.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { captureAndroidSnapshotWithHelperSession } from '../snapshot-helper-session.ts';
import {
  acquireAndroidSnapshotHelperSession,
  runAndroidHelperOneShot,
  resetAndroidSnapshotHelperSessions,
  getLiveAndroidSnapshotHelperSession,
  stopAndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import {
  isAndroidHelperAdmissionRevoked,
  isAndroidSnapshotHelperRuntimeOccupiedError,
  recordAndroidSnapshotHelperRelease,
  recoverAndroidSnapshotHelperRetirement,
  retireAndroidHelperKeys,
} from '../snapshot-helper-retirement.ts';
import {
  createSessionProvider,
  FakeAndroidProcess,
  isAndroidHelperForwardRemoval,
  isAndroidHelperRuntimeForceStop,
  type SessionProviderOptions,
} from './snapshot-helper-session.fixtures.ts';
import type { AndroidAdbExecutor, AndroidAdbProvider } from '../adb-executor.ts';
import type { AndroidSnapshotHelperCaptureOptions } from '../snapshot-helper-types.ts';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { mkdtempForTest } from './test-utils/tmp-dir.ts';
import { currentInstallCheck } from './test-utils/android-snapshot-helper.ts';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';

beforeEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

test('returns undefined when persistent sessions are disabled', async () => {
  process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION = '0';
  const calls: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls });

  const output = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );

  assert.equal(output, undefined);
  assert.deepEqual(calls, []);
});

test('returns undefined when the adb provider cannot spawn a helper process', async () => {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const output = await captureAndroidSnapshotWithHelperSession(
    { adb, deviceKey: 'android:emulator-5554' },
    currentInstallCheck(),
  );

  assert.equal(output, undefined);
  assert.deepEqual(calls, []);
});

test('a session-capable helper that never answers readiness earns only finite backoff', async () => {
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls: [], spawnArgs });
  // Nothing about the artifact predicted the failure, so it is treated as transient: one start, a
  // timed backoff, and the build is tried again once the backoff has run out.
  const adbProvider: AndroidAdbProvider = {
    ...provider,
    spawn: (args) => {
      spawnArgs.push(args);
      return new FakeAndroidProcess();
    },
  };
  const options: AndroidSnapshotHelperCaptureOptions = {
    adb: provider.exec,
    adbProvider,
    deviceKey: 'android:emulator-5554',
    commandTimeoutMs: 50,
  };

  assert.equal(
    await captureAndroidSnapshotWithHelperSession(options, currentInstallCheck()),
    undefined,
  );
  assert.equal(
    await captureAndroidSnapshotWithHelperSession(options, currentInstallCheck()),
    undefined,
  );
  assert.equal(spawnArgs.length, 1);
  skewClockPastSessionBackoff();
  assert.equal(
    await captureAndroidSnapshotWithHelperSession(options, currentInstallCheck()),
    undefined,
  );
  assert.equal(spawnArgs.length, 2);
});

test('a helper that never starts is not spawned again on every command', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls });
  // The spawned instrumentation never announces readiness, so every start spends the caller's whole
  // command budget failing before the one-shot transport answers. Paying for that on every command
  // is what made the commands of #2553 take roughly twice as long.
  const adbProvider: AndroidAdbProvider = {
    ...provider,
    spawn: (args) => {
      spawnArgs.push(args);
      return new FakeAndroidProcess();
    },
  };

  for (let command = 0; command < 3; command += 1) {
    const output = await captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider,
        deviceKey: 'android:emulator-5554',
        commandTimeoutMs: 50,
      },
      currentInstallCheck(),
    );
    assert.equal(output, undefined, 'the one-shot transport answers every command');
  }

  assert.equal(spawnArgs.length, 1, 'a failed start earns a backoff, not another spawn');
  assert.equal(
    calls.filter((args) => args[0] === 'forward' && args[1]?.startsWith('tcp:')).length,
    1,
  );

  // The backoff belongs to one helper build under one set of budgets, not to the device forever.
  const otherBuild = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider,
      deviceKey: 'android:emulator-5554',
      commandTimeoutMs: 50,
      waitForIdleTimeoutMs: 40,
    },
    currentInstallCheck(),
  );

  assert.equal(otherBuild, undefined);
  assert.equal(spawnArgs.length, 2, 'a different capture identity is not covered by the backoff');
});

test('a session start waits only as long as the caller budgeted for one helper command', async () => {
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls: [], spawnArgs });
  const startedAtMs = Date.now();

  // The spawned instrumentation never announces readiness, so only the caller's own command budget
  // ends the wait. A fixed floor above it would starve the one-shot transport this call falls back to.
  const output = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: {
        ...provider,
        spawn: (args) => {
          spawnArgs.push(args);
          return new FakeAndroidProcess();
        },
      },
      deviceKey: 'android:emulator-5554',
      commandTimeoutMs: 50,
    },
    currentInstallCheck(),
  );

  assert.equal(output, undefined);
  assert.equal(spawnArgs.length, 1);
  assert.ok(
    Date.now() - startedAtMs < 3_000,
    'the start obeys the caller budget, not a fixed floor',
  );
});

test('a generous caller budget buys a slow session command, and never more than the caller allowed', () => {
  // A capture-sized guess is what pushed the slow hosts of #2553 off the persistent path even when
  // `--timeout` left plenty of room for the same start in the one-shot transport. The same share
  // bounds a capture: a 5 s guess retired every slow-but-healthy capture of a screen that repaints
  // every second (tester-army/e2e#841).
  assert.equal(resolveAndroidSnapshotHelperSessionBudgetMs(60_000), 30_000);
  assert.equal(resolveAndroidSnapshotHelperSessionBudgetMs(30_000), 15_000);
  // A short budget buys nothing extra, and a tiny one is not answered with a longer wait.
  assert.equal(resolveAndroidSnapshotHelperSessionBudgetMs(6_000), 5_000);
  assert.equal(resolveAndroidSnapshotHelperSessionBudgetMs(1_000), 1_000);
});

test('a session capture keeps a short connect wait and the full session share of the budget', () => {
  // The transport deadline is the session share, not the connect wait plus overhead: with the
  // production budgets a capture may take 15 s before it is retired instead of 5 s
  // (tester-army/e2e#841). The native wait sent to the helper stays at 2 s, so the session identity
  // (which keys on it) does not change and no running session is restarted by this rule.
  const resolved = resolveAndroidSnapshotHelperSessionCaptureOptions({
    waitForIdleTimeoutMs: 500,
    waitForIdleQuietMs: 100,
    timeoutMs: 5_000,
    commandTimeoutMs: 30_000,
    maxDepth: 128,
    maxNodes: 5_000,
    packageName: 'com.callstack.agentdevice.snapshothelper',
    runner: 'com.callstack.agentdevice.snapshothelper/.SnapshotInstrumentation',
  });
  assert.equal(resolved.timeoutMs, 2_000);
  assert.equal(resolved.commandTimeoutMs, 15_000);
});

test('a session that reaches ready settles a release the device could not confirm', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const deviceKey = 'android:emulator-5554';
  // The device answers every process read with an adb error no classifier lists, and the first
  // session ignores its quit, so that teardown records a release nothing could prove.
  const provider = createSessionProvider({
    calls,
    spawnArgs,
    quitResponseMode: 'malformed',
    runtimeRelease: 'closed',
  });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey,
      commandTimeoutMs: 400,
    },
    currentInstallCheck(),
  );
  await stopAndroidSnapshotHelperSession((await getLiveAndroidSnapshotHelperSession(deviceKey))!);

  const started = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey,
      commandTimeoutMs: 400,
    },
    currentInstallCheck(),
  );
  assert.equal(started?.metadata.sessionReused, false);
  const forceStopsWhilePending = calls.filter(isAndroidHelperRuntimeForceStop).length;

  // `am instrument` force-stops whatever is already instrumenting the helper package, so the helper
  // that just reported itself ready is the only one the device has, and the pending release went
  // away with the process that owed it.
  const reused = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey,
      commandTimeoutMs: 400,
    },
    currentInstallCheck(),
  );

  assert.equal(reused?.metadata.sessionReused, true);
  assert.equal(
    calls.filter(isAndroidHelperRuntimeForceStop).length,
    forceStopsWhilePending,
    'a live session is not force-stopped for a release its own readiness settled',
  );
});

test('a session whose capture timed out is not restarted by the next command', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls, spawnArgs, stalledSnapshots: 1 });
  const capture = () =>
    captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey: 'android:emulator-5554',
        commandTimeoutMs: 400,
      },
      currentInstallCheck(),
    );

  assert.equal(await capture(), undefined, 'the timed-out session falls back to one-shot');
  assert.equal(await capture(), undefined, 'the next command answers one-shot as well');
  assert.equal(spawnArgs.length, 1, 'a timed-out session earns a backoff, not another spawn');
  assert.equal(
    calls.some(isAndroidHelperRuntimeForceStop),
    true,
    'the timed-out helper is stopped',
  );
});

test('a reused session whose restart also times out keeps the helper build one-shot until reset', async () => {
  const spawnArgs: (readonly string[])[] = [];
  // Each helper answers once and then goes silent: the idle freeze of #3929. Force-stop kills the
  // frozen process cleanly, so the retirement proves release and only the timeout tells.
  const provider = createSessionProvider({
    calls: [],
    spawnArgs,
    answeredSnapshotsBeforeStall: 1,
    stalledSnapshots: 1,
    stallingHelpers: 2,
  });
  const capture = (deviceKey: string) =>
    captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey,
        commandTimeoutMs: 400,
      },
      currentInstallCheck(),
    );
  const logPath = path.join(
    await mkdtempForTest('agent-device-android-session-disable-diag-'),
    'diag.ndjson',
  );

  await withDiagnosticsScope({ debug: true, logPath }, async () => {
    assert.equal((await capture('android:coloros-16'))?.metadata.transport, 'persistent-session');
    assert.equal(await capture('android:coloros-16'), undefined, 'the frozen session falls back');
    skewClockPastSessionBackoff();
    assert.equal((await capture('android:coloros-16'))?.metadata.transport, 'persistent-session');
    assert.equal(await capture('android:coloros-16'), undefined, 'the restarted one freezes too');
    skewClockPastSessionBackoff();
    assert.equal(
      await capture('android:coloros-16'),
      undefined,
      'the next command answers one-shot after any ordinary backoff has run out',
    );
    assert.equal(spawnArgs.length, 2, 'the frozen helper build is not spawned again');
    const otherDevice = await capture('android:other-device');
    assert.equal(otherDevice?.metadata.transport, 'persistent-session');
  });

  const log = await fs.readFile(logPath, 'utf8');
  assert.match(log, /"phase":"android_snapshot_helper_session_stop"[^\n]*"release":"released"/);
  assert.match(log, /android_snapshot_helper_persistent_session_disabled/);

  await resetAndroidSnapshotHelperSessions();
  const fresh = await capture('android:coloros-16');
  assert.equal(spawnArgs.length, 4, 'reset allows a fresh persistent attempt');
  assert.equal(fresh?.metadata.transport, 'persistent-session');
});

test('a reused session that times out once is restarted after the backoff', async () => {
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({
    calls: [],
    spawnArgs,
    answeredSnapshotsBeforeStall: 1,
    stalledSnapshots: 1,
  });
  const capture = () =>
    captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey: 'android:emulator-5554',
        commandTimeoutMs: 400,
      },
      currentInstallCheck(),
    );

  assert.equal((await capture())?.metadata.transport, 'persistent-session');
  assert.equal(await capture(), undefined, 'the silent session falls back');
  assert.equal(await capture(), undefined, 'the ordinary backoff still applies');
  skewClockPastSessionBackoff();
  assert.equal((await capture())?.metadata.transport, 'persistent-session');
  assert.equal((await capture())?.metadata.sessionReused, true);
  assert.equal(spawnArgs.length, 2);
});

test('a reused capture that answers clears the earlier timeout of its helper build', async () => {
  const spawnArgs: (readonly string[])[] = [];
  // Two helpers in a row answer a first and a reused capture before going silent.
  const provider = createSessionProvider({
    calls: [],
    spawnArgs,
    answeredSnapshotsBeforeStall: 2,
    stalledSnapshots: 1,
    stallingHelpers: 2,
  });
  const capture = () =>
    captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey: 'android:emulator-5554',
        commandTimeoutMs: 400,
      },
      currentInstallCheck(),
    );

  for (let helper = 1; helper <= 2; helper += 1) {
    assert.equal((await capture())?.metadata.transport, 'persistent-session');
    assert.equal((await capture())?.metadata.sessionReused, true);
    assert.equal(await capture(), undefined, 'the silent session falls back');
    skewClockPastSessionBackoff();
  }
  assert.equal((await capture())?.metadata.transport, 'persistent-session');
  assert.equal(spawnArgs.length, 3);
});

test('a first capture that times out on a fresh session only earns the ordinary backoff', async () => {
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls: [], spawnArgs, stalledSnapshots: 1 });
  const capture = () =>
    captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey: 'android:emulator-5554',
        commandTimeoutMs: 400,
      },
      currentInstallCheck(),
    );
  const logPath = path.join(
    await mkdtempForTest('agent-device-android-session-first-timeout-diag-'),
    'diag.ndjson',
  );

  await withDiagnosticsScope({ debug: true, logPath }, async () => {
    assert.equal(await capture(), undefined);
    skewClockPastSessionBackoff();
    assert.equal((await capture())?.metadata.transport, 'persistent-session');
  });

  assert.equal(spawnArgs.length, 2, 'the backoff ran out and a new helper was started');
  const log = await fs.readFile(logPath, 'utf8');
  assert.doesNotMatch(log, /android_snapshot_helper_persistent_session_disabled/);
});

test('a retirement whose forward removal stalls still falls back to one-shot', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const cleanupAborts: (readonly string[])[] = [];
  // The forward removal hangs until the retirement budget aborts it.
  const provider = createSessionProvider({
    calls,
    spawnArgs,
    cleanupAborts,
    stalledSnapshots: 1,
    stalledForwardRemovals: 1,
  });
  const logPath = path.join(
    await mkdtempForTest('agent-device-android-session-cleanup-timeout-diag-'),
    'diag.ndjson',
  );

  await withDiagnosticsScope({ debug: true, logPath }, async () => {
    assert.equal(
      await captureAndroidSnapshotWithHelperSession(
        {
          adb: provider.exec,
          adbProvider: provider,
          deviceKey: 'android:emulator-5554',
          commandTimeoutMs: 400,
        },
        currentInstallCheck(),
      ),
      undefined,
      'the stalled cleanup still falls back to one-shot',
    );
  });

  assert.equal(cleanupAborts.filter(isAndroidHelperForwardRemoval).length, 1);
  const log = await fs.readFile(logPath, 'utf8');
  assert.match(log, /"externalCleanupTimedOut":true/);
});

/** Moves the module clock past the longest backoff a failed capture can earn on its own. */
const realNow = Date.now.bind(Date);
let clockSkewMs = 0;

function skewClockPastSessionBackoff(): void {
  clockSkewMs += 10 * 60_000;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockSkewMs);
}

test('starts and reuses a persistent Android snapshot helper session', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls, spawnArgs });

  const first = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
      helperVersion: '0.16.2',
      helperVersionCode: 16002,
    },
    currentInstallCheck(),
  );
  const second = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
      helperVersion: '0.16.2',
      helperVersionCode: 16002,
    },
    currentInstallCheck(),
  );

  assert.match(first?.xml ?? '', /snapshot 1/);
  assert.equal(first?.metadata.transport, 'persistent-session');
  assert.equal(first?.metadata.sessionReused, false);
  assert.equal(first?.metadata.elapsedMs, 7);
  assert.match(second?.xml ?? '', /snapshot 2/);
  assert.equal(second?.metadata.transport, 'persistent-session');
  assert.equal(second?.metadata.sessionReused, true);
  assert.equal(spawnArgs.length, 1);
  assert.equal(
    calls.filter((args) => args[0] === 'forward' && args[1]?.startsWith('tcp:')).length,
    1,
  );
  // The device end of the forward is the helper's abstract socket, so the helper can admit only
  // the forwarded adbd peer before reading a command (#4519); never a device TCP port.
  const forward = calls.find((args) => args[0] === 'forward' && args[1]?.startsWith('tcp:'));
  const forwardedPort = Number(String(forward?.[1]).slice('tcp:'.length));
  assert.deepEqual(forward, [
    'forward',
    `tcp:${forwardedPort}`,
    `localabstract:agentdevice-snapshot-helper-${forwardedPort}`,
  ]);
});

test('restarts the helper session when capture options change', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls, spawnArgs });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
      waitForIdleTimeoutMs: 25,
    },
    currentInstallCheck(),
  );
  const restarted = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
      waitForIdleTimeoutMs: 50,
    },
    currentInstallCheck(),
  );

  assert.equal(restarted?.metadata.sessionReused, false);
  assert.equal(spawnArgs.length, 2);
  assert.equal(
    calls.some((args) => args[0] === 'forward' && args[1] === '--remove'),
    true,
  );
});

test('a session whose helper process died is not written to again', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls, spawnArgs, processes });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  processes[0]!.emitExit(137, null);

  const restarted = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );

  assert.equal(restarted?.metadata.sessionReused, false);
  assert.equal(spawnArgs.length, 2);
  assert.equal(
    calls.some((args) => args[0] === 'forward' && args[1] === '--remove'),
    true,
  );
});

test('a quit acknowledged and followed by process exit skips the force-stop round trip', async () => {
  const calls: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls, processes, quitExitDelayMs: 25 });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  await resetAndroidSnapshotHelperSessions();

  assert.equal(processes.length, 1);
  assert.equal(processes[0]?.killed, false);
  // Acknowledged quit plus an observed exit IS the release evidence, so the extra adb round trip
  // buys nothing.
  assert.equal(calls.some(isHelperRuntimeForceStop), false);
});

test('a quit acknowledged by a helper the host then killed still force-stops the runtime', async () => {
  const calls: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({
    calls,
    processes,
    quitExit: { code: null, signal: 'SIGKILL' },
  });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  await resetAndroidSnapshotHelperSessions();

  // The ack alone only says the helper heard us. A host process that ended on a signal says the
  // transport died, not that the instrumentation finished releasing UiAutomation — so the second
  // half of the release evidence is missing and the device-side stop must still run.
  assert.equal(calls.some(isHelperRuntimeForceStop), true);
});

test('a quit acknowledged after the host process already died still force-stops the runtime', async () => {
  const calls: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls, processes });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  // The host `am instrument` child is gone before the teardown starts, yet the device-side helper
  // answers `quit` through the still-open forward: positive evidence that it OUTLIVED its host.
  processes[0]?.emitExit(0, null);
  await resetAndroidSnapshotHelperSessions();

  assert.equal(calls.some(isHelperRuntimeForceStop), true);
});

test('force terminates the helper when quit is not acknowledged', async () => {
  const calls: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls, processes, quitResponseMode: 'malformed' });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  await resetAndroidSnapshotHelperSessions();

  assert.equal(processes.length, 1);
  assert.equal(processes[0]?.killed, true);
  // Nothing proved the helper released UiAutomation, so the device-side stop must still run.
  assert.equal(calls.some(isHelperRuntimeForceStop), true);
});

test('keeps the device-side stop when the transport cannot prove the device exit status', async () => {
  const calls: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls, processes, shellProtocolV2: false });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  await resetAndroidSnapshotHelperSessions();

  // Same host-side evidence as the skip above — acknowledged quit, host child exited 0 — but this
  // transport has no shell protocol v2, so adb reports 0 for instrumentation that never finished.
  // That 0 is not release evidence, and the device-side stop stays.
  assert.equal(calls.some(isHelperRuntimeForceStop), true);
});

test('keeps the device-side stop when the transport capability is unknown', async () => {
  const calls: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls, processes, featureProbeFailure: true });

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey: 'android:emulator-5554',
    },
    currentInstallCheck(),
  );
  await resetAndroidSnapshotHelperSessions();

  // An adb that cannot answer the probe never proved anything either.
  assert.equal(calls.some(isHelperRuntimeForceStop), true);
});

test('probes the adb transport once per device instead of once per teardown', async () => {
  const calls: (readonly string[])[] = [];
  const provider = createSessionProvider({ calls });
  const deviceKey = 'android:emulator-5554';

  for (let teardown = 0; teardown < 2; teardown += 1) {
    await captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey,
      },
      currentInstallCheck(),
    );
    await stopAndroidSnapshotHelperSession((await getLiveAndroidSnapshotHelperSession(deviceKey))!);
  }

  assert.equal(calls.filter((args) => args[0] === 'features').length, 1);
  assert.equal(calls.some(isHelperRuntimeForceStop), false);
});

test('a teardown observes rejected stops before and after the shared deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await withDiagnosticsScope({}, async () => {
      const closing = retireAndroidHelperKeys(
        ['early', 'late'],
        async (key) => {
          if (key === 'late') await new Promise((resolve) => setTimeout(resolve, 10_001));
          throw new Error('stop failed');
        },
        { cause: 'test' },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      assert.equal(await closing, false);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(countDiagnosticEventsByPhase(['android_snapshot_helper_release_uncertain']), 2);
    });
  } finally {
    vi.useRealTimers();
  }
});

const retirementCases = ['registered', 'draining', 'late', 'released'];
test.each(retirementCases)('whole-module reset handles %s retirement', async (phase) => {
  const options: SessionProviderOptions = {
    calls: [],
    quitResponseMode: 'malformed',
    runtimeRelease: phase === 'released' ? 'released' : 'occupied',
  };
  const provider = createSessionProvider(options);
  const warnings = () =>
    countDiagnosticEventsByPhase(['android_snapshot_helper_release_uncertain']);
  let atDeadline: number | undefined;
  let reset: Promise<void> | undefined;
  const exec = provider.exec;
  provider.exec = async (args, opts) => {
    if (phase !== 'registered' && isAndroidHelperRuntimeForceStop(args) && !reset) {
      // The independent stop removed its generation before starting this transport call.
      if (phase === 'late') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      reset = resetAndroidSnapshotHelperSessions();
      if (phase === 'late') {
        await vi.advanceTimersByTimeAsync(10_000);
        await reset;
        atDeadline = warnings();
      }
    }
    return await exec(args, opts);
  };
  const deviceKey = 'android:emulator-5554';

  await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey,
    },
    currentInstallCheck(),
  );
  await withDiagnosticsScope({}, async () => {
    if (phase === 'registered') await resetAndroidSnapshotHelperSessions();
    else {
      const session = await getLiveAndroidSnapshotHelperSession(deviceKey);
      assert.ok(session);
      try {
        await stopAndroidSnapshotHelperSession(session, { force: true });
        assert.ok(reset);
        await reset;
      } finally {
        vi.useRealTimers();
      }
    }
    if (phase === 'late') assert.equal(atDeadline, 1);
    assert.equal(warnings(), phase === 'released' ? 0 : 1);
    assert.equal(countDiagnosticEventsByPhase(['android_snapshot_helper_retirement_pending']), 0);
  });
  const forceStopsAfterReset = countForceStops(options);
  assert.equal(await getLiveAndroidSnapshotHelperSession(deviceKey), undefined);

  await recoverAndroidSnapshotHelperRetirement({
    deviceKey,
    adb: provider.exec,
  });

  assert.ok(forceStopsAfterReset > 0, 'the teardown stopped the runtime');
  assert.equal(countForceStops(options), forceStopsAfterReset);
});

const recoveryCases = [
  ['released', 'released'],
  ['occupied', 'occupied'],
  ['unknown', 'unreadable'],
  ['canceled', 'released'],
  ['late unknown', 'unreadable'],
  ['late release', 'released'],
  ['one-shot', 'released'],
] as const;
test.each(recoveryCases)('reset during helper recovery: %s', async (phase, runtimeRelease) => {
  const deviceKey = 'android:emulator-5554';
  const controller = new AbortController();
  const options: SessionProviderOptions = {
    calls: [],
    quitResponseMode: 'malformed',
    runtimeRelease,
  };
  const provider = createSessionProvider(options);
  const successor = runtimeRelease === 'released' && phase !== 'canceled';
  const late = phase === 'late unknown' || phase === 'late release';
  const warnings = () =>
    countDiagnosticEventsByPhase(['android_snapshot_helper_release_uncertain']);
  let atDeadline: number | undefined;
  const pending = () =>
    recordAndroidSnapshotHelperRelease({
      deviceKey,
      adb: provider.exec,
      packageName: 'com.callstack.agentdevice.snapshothelper',
      cause: 'offline',
      release: 'unknown',
    });
  const exec = provider.exec;
  let reset: Promise<void> | undefined;
  provider.exec = async (args, opts) => {
    if (!reset && isAndroidHelperRuntimeForceStop(args)) {
      if (late) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      reset = resetAndroidSnapshotHelperSessions();
      if (successor) await pending();
      if (phase === 'canceled') controller.abort(new Error('canceled'));
      if (late) {
        await vi.advanceTimersByTimeAsync(10_000);
        await reset;
        atDeadline = warnings();
      }
    }
    return await exec(args, opts);
  };
  const params = {
    deviceKey,
    adb: provider.exec,
    adbProvider: provider,
    signal: controller.signal,
  };
  const acquire = () => acquireAndroidSnapshotHelperSession(params, currentInstallCheck());
  const replacing = phase === 'one-shot' ? (await acquire())!.session : undefined;
  if (!replacing) await pending();
  try {
    await withDiagnosticsScope({}, async () => {
      const run = replacing
        ? runAndroidHelperOneShot({ ...params, replacing, command: 'snapshot' }, async () =>
            assert.fail('stale launch'),
          )
        : acquire();
      await assert.rejects(run, (error) => {
        if (phase === 'canceled') return error === controller.signal.reason;
        return phase === 'occupied'
          ? isAndroidSnapshotHelperRuntimeOccupiedError(error)
          : isAndroidHelperAdmissionRevoked(error);
      });
      assert.ok(reset);
      await reset;
      if (late) assert.equal(atDeadline, 1);
      assert.equal(warnings(), late || !successor ? 1 : 0);
    });
  } finally {
    vi.useRealTimers();
  }
  assert.equal(countForceStops(options), 1);
  options.runtimeRelease = 'released';
  await recoverAndroidSnapshotHelperRetirement({ deviceKey, adb: provider.exec });
  assert.equal(countForceStops(options), successor ? 2 : 1);
});

function countForceStops(options: SessionProviderOptions): number {
  return options.calls.filter((args) => isHelperRuntimeForceStop(args)).length;
}

function isHelperRuntimeForceStop(args: readonly string[]): boolean {
  return args.join(' ') === 'shell am force-stop com.callstack.agentdevice.snapshothelper';
}

test('records a declined acquisition in its request diagnostics', async () => {
  const dir = await mkdtempForTest('android-session-decline-');
  const logPath = path.join(dir, 'request.ndjson');
  try {
    process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION = '0';
    const provider = createSessionProvider({ calls: [] });
    await withDiagnosticsScope(
      { debug: true, logPath, session: 'fixture', requestId: 'req-decline', command: 'snapshot' },
      async () => {
        assert.equal(
          await captureAndroidSnapshotWithHelperSession(
            {
              adb: provider.exec,
              adbProvider: provider,
              deviceKey: 'android:emulator-5554',
            },
            currentInstallCheck(),
          ),
          undefined,
        );
      },
    );
    const events = (await fs.readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(
      events.some(
        (event) =>
          event.phase === 'android_snapshot_helper_session_acquisition' &&
          event.data.outcome === 'disabled' &&
          event.requestId === 'req-decline',
      ),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
