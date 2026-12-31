import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { IOS_SIMULATOR } from './device-fixtures.ts';
import { appleRunnerTestHost } from '../test-host.ts';
import {
  captureDiagnostics,
  makeClassifyOwnerLivenessViaMocks,
  makeBackgroundRunner,
  makeRunnerLease,
  runnerConnectFailure,
  runnerError,
  runnerResponse,
  RUNNER_CACHE_METADATA_FIXTURE,
  RUNNER_CACHE_KEY_FIXTURE,
} from './runner-session-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import { assertProducedRunnerRequests } from '@agent-device/test-kit';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import { prewarmIosRunnerSession } from '../index.ts';
import { runnerOwnerToken, writeRunnerLease } from '../runner-lease.ts';
import {
  abortAllIosRunnerSessions,
  detachIosRunnerSessionsForShutdown,
  ensureRunnerSession,
  executeRunnerCommandWithSession,
  readRunnerSessionLiveness,
  releaseIosRunnerOnClose,
  stopIosRunnerSession,
  stopAllIosRunnerSessions,
  type RunnerSession,
} from '../runner-session.ts';

// The runner half of the close-finalization seam (#2615): the retain intent the Apple lifecycle
// passes once to `releaseIosRunnerOnClose`, and the runner module's own decision over it.
// `platform-apple`'s `lifecycle.test.ts` pins the intent lifecycle supplies, its release-before-alerts
// order and the daemon-shutdown skip; `runner-session-close.test.ts` pins the occupancy stamps and the
// disposal the decision reads. This file owns the truth table between them: no runner state is
// inspected on the way.

const {
  mockCleanupTempFile,
  mockEnsureXctestrunArtifact,
  mockGetFreePort,
  mockIsProcessAlive,
  mockIsProcessGroupAlive,
  mockPrepareXctestrunWithEnv,
  mockReadProcessCommand,
  mockReadProcessStartTime,
  mockResolveExpectedRunnerCacheMetadata,
  mockResolveRunnerDerivedPath,
  mockRunAppleToolCommand,
  mockRunCmdBackground,
  mockRunXcrun,
  mockSendRunnerCommandOnce,
  mockSignalPidsBestEffort,
  mockSignalProcessGroupBestEffort,
  mockWaitForRunner,
} = vi.hoisted(() => ({
  mockCleanupTempFile: vi.fn(),
  mockEnsureXctestrunArtifact: vi.fn(),
  mockGetFreePort: vi.fn(),
  mockIsProcessAlive: vi.fn(),
  mockIsProcessGroupAlive: vi.fn(),
  mockPrepareXctestrunWithEnv: vi.fn(),
  mockReadProcessCommand: vi.fn((_pid: number) => null as string | null),
  mockReadProcessStartTime: vi.fn((_pid: number) => 'fixed-test-owner-start-time' as string | null),
  mockResolveExpectedRunnerCacheMetadata: vi.fn(),
  mockResolveRunnerDerivedPath: vi.fn(),
  mockRunAppleToolCommand: vi.fn(),
  mockRunCmdBackground: vi.fn(),
  mockRunXcrun: vi.fn(),
  mockSendRunnerCommandOnce: vi.fn(),
  mockSignalPidsBestEffort: vi.fn(),
  mockSignalProcessGroupBestEffort: vi.fn(),
  mockWaitForRunner: vi.fn(),
}));

const TEST_OWNER_START_TIME = 'fixed-test-owner-start-time';

vi.mock('../runner-io.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-io.ts')>('../runner-io.ts');
  return {
    ...actual,
    cleanupTempFile: mockCleanupTempFile,
    getFreePort: mockGetFreePort,
  };
});

vi.mock('../runner-startup-transport.ts', async () => {
  const actual = await vi.importActual<typeof import('../runner-startup-transport.ts')>(
    '../runner-startup-transport.ts',
  );
  return {
    ...actual,
    waitForRunner: mockWaitForRunner,
  };
});

vi.mock('../runner-transport.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-transport.ts')>('../runner-transport.ts');
  return {
    ...actual,
    sendRunnerCommandOnce: mockSendRunnerCommandOnce,
  };
});

vi.mock('../runner-xctestrun.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../runner-xctestrun.ts')>('../runner-xctestrun.ts');
  return {
    ...actual,
    ensureXctestrunArtifact: mockEnsureXctestrunArtifact,
    prepareXctestrunWithEnv: mockPrepareXctestrunWithEnv,
    resolveExpectedRunnerCacheMetadata: mockResolveExpectedRunnerCacheMetadata,
    resolveRunnerDerivedPath: mockResolveRunnerDerivedPath,
  };
});

// Long enough that no case here can watch it fire: a retained close must arm the idle stop, and
// the non-retained close that must cancel it proves itself by the absence of the
// `ios_runner_idle_stop` phase under a window short enough to elapse inside one case.
const IDLE_WINDOW_OUTLIVES_RUN_MS = '600000';

let destination: net.Server;
let destinationConnections: net.Socket[];

afterEach(async () => {
  await abortAllIosRunnerSessions();
  for (const socket of destinationConnections) socket.destroy();
  await new Promise<void>((resolve) => destination.close(() => resolve()));
});

beforeEach(async () => {
  appleRunnerTestHost.update({
    runCmdBackground: mockRunCmdBackground,
    isProcessAlive: mockIsProcessAlive,
    isProcessGroupAlive: mockIsProcessGroupAlive,
    readProcessCommand: mockReadProcessCommand,
    readProcessStartTime: mockReadProcessStartTime,
    signalPidsBestEffort: mockSignalPidsBestEffort,
    signalProcessGroupBestEffort: mockSignalProcessGroupBestEffort,
    runAppleToolCommand: mockRunAppleToolCommand,
    runXcrun: mockRunXcrun,
    leaseOwnerStateDir: () => undefined,
    classifyOwnerLiveness: makeClassifyOwnerLivenessViaMocks({
      isProcessAlive: (pid) => Boolean(mockIsProcessAlive(pid)),
      readProcessStartTime: (pid) => (mockReadProcessStartTime(pid) as string | null) ?? null,
    }),
  });
  await abortAllIosRunnerSessions();
  vi.resetAllMocks();
  process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR = mkdtempForTestSync(
    'agent-device-close-finalize-',
  );
  process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = IDLE_WINDOW_OUTLIVES_RUN_MS;
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockEnsureXctestrunArtifact.mockResolvedValue({
    xctestrunPath: '/tmp/base-runner.xctestrun',
    derived: '/tmp/derived',
    cacheKey: RUNNER_CACHE_KEY_FIXTURE,
    cache: 'miss',
    artifact: 'rebuilt',
    buildMs: 12,
    xctestrunPathSource: 'build',
  });
  destinationConnections = [];
  destination = net.createServer((socket) => destinationConnections.push(socket));
  await new Promise<void>((resolve) => destination.listen(0, '127.0.0.1', resolve));
  mockGetFreePort.mockResolvedValue((destination.address() as net.AddressInfo).port);
  mockPrepareXctestrunWithEnv.mockResolvedValue({
    xctestrunPath: '/tmp/session-runner.xctestrun',
    jsonPath: '/tmp/session-runner.json',
  });
  mockResolveExpectedRunnerCacheMetadata.mockReturnValue(RUNNER_CACHE_METADATA_FIXTURE);
  mockResolveRunnerDerivedPath.mockReturnValue('/tmp/derived');
  mockRunCmdBackground.mockReturnValue(makeBackgroundRunner(4242));
  mockRunAppleToolCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockIsProcessAlive.mockReturnValue(true);
  mockIsProcessGroupAlive.mockReturnValue(false);
  mockReadProcessCommand.mockReturnValue(null);
  mockReadProcessStartTime.mockImplementation((pid: number) =>
    pid === process.pid ? TEST_OWNER_START_TIME : null,
  );
  // A fresh Response per call: a fetch body is single-read, and a shared instance would be
  // consumed by the first readiness preflight of a file that sends more than one command.
  mockWaitForRunner.mockImplementation(async () => runnerResponse({ uptimeMs: 1 }));
});

test('a retained close over an idle runner keeps that runner warm for the next open (#2615)', async () => {
  const device = deviceNamed('close-finalize-warm-reuse');
  const session = await ensureReadyRunner(device);

  const diagnostics = await captureDiagnostics(async () => {
    await closeRunner(device, true);
  });

  assert.match(diagnostics, /"phase":"ios_runner_idle_stop_scheduled"/);
  assert.doesNotMatch(diagnostics, /ios_runner_retain_skipped_busy/);
  assert.equal(readRunnerSessionLiveness(device.id)?.sessionId, session.sessionId);
  assert.ok(runnerLeaseExists(device.id));
  // The next open gets the same runner and launches nothing.
  assert.equal((await ensureRunnerSession(device, {})).sessionId, session.sessionId);
  assert.equal(mockRunCmdBackground.mock.calls.length, 1);
});

test('a retained close disposes a runner still draining so the next open boots a clean one (#2552, #2615)', async () => {
  const device = deviceNamed('close-finalize-busy-dispose');
  const session = await ensureReadyRunner(device);
  await refuseWithRunnerBusy(device, session);

  const diagnostics = await captureDiagnostics(async () => {
    await closeRunner(device, true);
  });

  assert.match(diagnostics, /"phase":"ios_runner_retain_skipped_busy"/);
  assert.doesNotMatch(diagnostics, /"phase":"ios_runner_idle_stop_scheduled"/);
  assert.equal(readRunnerSessionLiveness(device.id), null);
  assert.equal(runnerLeaseExists(device.id), false);
  assert.notEqual((await ensureRunnerSession(device, {})).sessionId, session.sessionId);
  assert.equal(mockRunCmdBackground.mock.calls.length, 2);
});

test('a non-retained close stops the runner and cancels the idle stop a retained close armed (#2615)', async () => {
  const device = deviceNamed('close-finalize-cancel-idle');
  await ensureReadyRunner(device);
  process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = '40';

  const diagnostics = await captureDiagnostics(async () => {
    await closeRunner(device, true);
    await closeRunner(device, false);
    // Past the window the first close armed: an uncancelled timer would stop the already
    // released runner and report `ios_runner_idle_stop`.
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  assert.match(diagnostics, /"phase":"ios_runner_idle_stop_scheduled"/);
  assert.doesNotMatch(diagnostics, /"phase":"ios_runner_idle_stop"/);
  assert.equal(readRunnerSessionLiveness(device.id), null);
  assert.equal(runnerLeaseExists(device.id), false);
});

test('a non-retained close releases an owned runner lease with no runner in memory (#2615)', async () => {
  const device = deviceNamed('close-finalize-orphan-lease');
  // A runner that already left the session map but whose lease this process still owns:
  // the unconditional stop owns that durable cleanup, so close must still await it.
  writeRunnerLease(makeRunnerLease({ deviceId: device.id, ownerToken: runnerOwnerToken() }));

  const diagnostics = await captureDiagnostics(async () => {
    await closeRunner(device, false);
  });

  assert.match(diagnostics, /"phase":"ios_runner_lease_cleanup"/);
  assert.match(diagnostics, /"reason":"owned"/);
  assert.equal(runnerLeaseExists(device.id), false);
  assert.equal(mockRunCmdBackground.mock.calls.length, 0);
});

test('a retained close with no runner in memory starts none and claims no lease (#2615)', async () => {
  const device = deviceNamed('close-finalize-no-runner-retain');

  const phases: string[] = [];
  appleRunnerTestHost.update({ emitDiagnostic: (event) => phases.push(event.phase) });

  await closeRunner(device, true);

  assert.deepEqual(phases, []);
  assert.equal(readRunnerSessionLiveness(device.id), null);
  assert.equal(mockRunCmdBackground.mock.calls.length, 0);
  assert.equal(runnerLeaseExists(device.id), false);
});

test('close retires a pending prewarm before its health failure can launch a replacement (#3359)', async () => {
  const device = deviceNamed('close-finalize-pending-prewarm');
  let rejectHealth!: (error: Error) => void;
  mockWaitForRunner.mockImplementationOnce(
    () =>
      new Promise<Response>((_resolve, reject) => {
        rejectHealth = reject;
      }),
  );
  const prewarm = prewarmIosRunnerSession(device);
  await vi.waitFor(() => assert.equal(mockWaitForRunner.mock.calls.length, 1));

  await closeRunner(device, true);
  rejectHealth(runnerConnectFailure('runner_connect_refused'));
  await prewarm;

  assert.equal(mockRunCmdBackground.mock.calls.length, 1);
  assert.equal(readRunnerSessionLiveness(device.id), null);
  assert.equal(runnerLeaseExists(device.id), false);
  assert.equal(
    mockRunXcrun.mock.calls.some(([args]) => args.includes('bootstatus')),
    false,
  );
});

test.each(['transport', 'restored_artifact', 'canceled'] as const)(
  'a retired prewarm cannot invalidate a retained ready generation after %s failure',
  async (failure) => {
    const device = deviceNamed('close-finalize-ready-prewarm');
    const connections: net.Socket[] = [];
    const listener = net.createServer((socket) => connections.push(socket));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    mockGetFreePort.mockResolvedValue((listener.address() as net.AddressInfo).port);
    if (failure === 'restored_artifact') {
      mockEnsureXctestrunArtifact.mockResolvedValue({
        xctestrunPath: '/tmp/base-runner.xctestrun',
        derived: '/tmp/derived',
        cacheKey: RUNNER_CACHE_KEY_FIXTURE,
        cache: 'exact',
        artifact: 'valid',
        buildMs: 0,
        xctestrunPathSource: 'build',
      });
    }
    let rejectHealth!: (error: Error) => void;
    mockWaitForRunner.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectHealth = reject;
        }),
    );
    try {
      const prewarm = prewarmIosRunnerSession(device);
      await vi.waitFor(() => assert.equal(mockWaitForRunner.mock.calls.length, 1));
      const session = await ensureRunnerSession(device, {});
      await executeRunnerCommandWithSession(
        device,
        session,
        { command: 'uptime' },
        undefined,
        1_000,
      );
      await closeRunner(device, true);
      await vi.waitFor(() => assert.equal(connections.length, 1));
      rejectHealth(
        failure === 'canceled'
          ? createRequestCanceledError()
          : runnerConnectFailure('runner_connect_refused'),
      );
      await prewarm;

      assert.equal(mockRunCmdBackground.mock.calls.length, 1);
      assert.equal(readRunnerSessionLiveness(device.id)?.sessionId, session.sessionId);
      assert.equal(mockSignalPidsBestEffort.mock.calls.length, 0);
    } finally {
      await stopIosRunnerSession(device.id);
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  },
);

test('graceful shutdown stops idle retained generations and hands off active ready generations', async () => {
  const idleDevice = deviceNamed('close-finalize-idle-handoff');
  const activeDevice = deviceNamed('close-finalize-active-handoff');
  const idle = await ensureReadyRunner(idleDevice);
  const active = await ensureReadyRunner(activeDevice);
  await closeRunner(idleDevice, true);

  assert.equal((await detachIosRunnerSessionsForShutdown()).length, 1);
  assert.equal(active.state, 'stopped');
  assert.equal(idle.state, 'ready');
  await stopAllIosRunnerSessions();
  assert.equal(idle.state, 'stopped');
  assert.equal(runnerLeaseExists(idleDevice.id), false);
  assert.equal(runnerLeaseExists(activeDevice.id), true);
});

test('an idle expiry disposes its retained generation and releases its lease', async () => {
  const device = deviceNamed('close-finalize-idle-expiry');
  const session = await ensureReadyRunner(device);
  vi.useFakeTimers();
  try {
    process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = '40';
    await closeRunner(device, true);
    await vi.advanceTimersByTimeAsync(40);
    assert.equal(readRunnerSessionLiveness(device.id), null);
    assert.equal(session.state, 'stopped');
    assert.equal(runnerLeaseExists(device.id), false);
  } finally {
    vi.useRealTimers();
  }
});

test('an idle expiry queued during reuse cannot stop the generation that was just claimed', async () => {
  const device = deviceNamed('close-finalize-expiry-during-reuse');
  const session = await ensureReadyRunner(device);
  vi.useFakeTimers();
  try {
    process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = '40';
    await closeRunner(device, true);
    const expire = AsyncResource.bind(() => vi.advanceTimersByTime(40));
    appleRunnerTestHost.update({
      emitDiagnostic: (event) => {
        if (event.phase === 'ios_runner_session_reuse') expire();
      },
    });
    assert.equal(await ensureRunnerSession(device, {}), session);
    await vi.runAllTimersAsync();
    assert.equal(readRunnerSessionLiveness(device.id)?.sessionId, session.sessionId);
    assert.equal(session.retention, undefined);
    assert.equal(mockRunCmdBackground.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('a kept physical runner is told to end itself, and its lease refuses adoption', async () => {
  const device = physicalDeviceNamed('close-finalize-self-stop');
  process.env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS = '60000';
  const session = await ensureReadyRunner(device);
  mockSendRunnerCommandOnce.mockImplementation(async () => runnerResponse({}));

  await closeRunner(device, true);

  const sent = mockSendRunnerCommandOnce.mock.calls.map(([, , command]) => command);
  assert.equal(sent.length, 1);
  assertProducedRunnerRequests(import.meta.filename, [
    ['ios-device.runner-retention.idle-stop', sent[0]],
  ]);
  assert.ok(session.retention);
  assert.equal(readRunnerLeaseFile(device.id).keptAfterClose, true);
});

test('a physical runner that does not confirm its idle stop is stopped at once', async () => {
  const device = physicalDeviceNamed('close-finalize-self-stop-lost');
  await ensureReadyRunner(device);
  mockSendRunnerCommandOnce.mockRejectedValue(new Error('device is not reachable'));

  await closeRunner(device, true);

  assert.equal(readRunnerSessionLiveness(device.id), null);
  assert.equal(runnerLeaseExists(device.id), false);
});

test('a physical runner from a named xctestrun file is never kept', async () => {
  const device = physicalDeviceNamed('close-finalize-external');
  mockEnsureXctestrunArtifact.mockResolvedValue({
    xctestrunPath: '/tmp/external.xctestrun',
    derived: '/tmp',
    cache: 'external',
    artifact: 'valid',
    buildMs: 0,
    xctestrunPathSource: 'external',
  });
  await ensureReadyRunner(device);
  mockSendRunnerCommandOnce.mockImplementation(async () => runnerResponse({}));

  await closeRunner(device, true);

  assert.equal(readRunnerSessionLiveness(device.id), null);
});

test('a session that names an xctestrun file does not get a kept physical runner', async () => {
  const device = physicalDeviceNamed('close-finalize-then-external');
  const kept = await ensureReadyRunner(device);
  mockSendRunnerCommandOnce.mockImplementation(async () => runnerResponse({}));
  await closeRunner(device, true);
  assert.ok(kept.retention);

  const next = await ensureRunnerSession(device, { iosXctestrunFile: '/tmp/external.xctestrun' });

  assert.notEqual(next, kept);
  assert.equal(kept.state, 'stopped');
  assert.equal(mockRunCmdBackground.mock.calls.length, 2);
});

test('a start that fails without using a retained runner leaves it retained', async () => {
  const device = deviceNamed('close-finalize-failed-start-retention');
  const session = await ensureReadyRunner(device);
  await closeRunner(device, true);

  const retention = session.retention;
  await assert.rejects(
    ensureRunnerSession(device, { expectedRunnerSessionId: 'another-runner-session' }),
  );
  assert.equal(session.retention, retention);
  assert.ok(session.retention);
  assert.equal(readRunnerSessionLiveness(device.id)?.sessionId, session.sessionId);
});

test('a runner disposal failure propagates out of close (#2615)', async () => {
  const device = deviceNamed('close-finalize-disposal-rejects');
  await ensureRunnerSession(device, {});
  mockCleanupTempFile.mockImplementation(() => {
    throw new Error('runner artifact cleanup failed');
  });

  try {
    await assert.rejects(() => closeRunner(device, false), /runner artifact cleanup failed/);
  } finally {
    mockCleanupTempFile.mockReset();
  }
});

test('a drain that lands after close is issued cannot return a busy runner to reuse (#2615)', async () => {
  const device = deviceNamed('close-finalize-queued-drain');
  const session = await ensureReadyRunner(device);
  await refuseWithRunnerBusy(device, session);
  // Hold the disposal open so a served reply that clears occupancy lands while close is in
  // flight, rather than counting microtasks around the check.
  let settleRunnerExit: (result: {
    exitCode: number;
    stdout: string;
    stderr: string;
  }) => void = () => {};
  session.launch.local!.testPromise = new Promise((resolve) => {
    settleRunnerExit = resolve;
  });

  const diagnostics = await captureDiagnostics(async () => {
    const draining = drainRunnerMainThread(device, session);
    const closing = closeRunner(device, true);
    settleRunnerExit({ exitCode: 0, stdout: '', stderr: '' });
    await closing;
    await draining;
  });

  assert.equal(session.runnerMainThreadBusy, false);
  assert.match(diagnostics, /"phase":"ios_runner_retain_skipped_busy"/);
  assert.doesNotMatch(diagnostics, /"phase":"ios_runner_idle_stop_scheduled"/);
  assert.equal(readRunnerSessionLiveness(device.id), null);
});

test('a failed start does not re-retain a runner a concurrent start already took over', async () => {
  const device = deviceNamed('close-finalize-concurrent-start');
  const session = await ensureReadyRunner(device);
  await closeRunner(device, true);
  const phases: string[] = [];
  appleRunnerTestHost.update({ emitDiagnostic: (event) => phases.push(event.phase) });

  const [failed, reused] = await Promise.allSettled([
    ensureRunnerSession(device, { expectedRunnerSessionId: 'another-runner-session' }),
    ensureRunnerSession(device, {}),
  ]);

  assert.equal(failed.status, 'rejected');
  assert.equal(
    (failed as PromiseRejectedResult).reason?.details?.reason,
    'runner_session_ownership_changed',
  );
  assert.equal(reused.status, 'fulfilled');
  assert.equal(
    (reused as PromiseFulfilledResult<RunnerSession>).value.sessionId,
    session.sessionId,
  );
  assert.doesNotMatch(phases.join('\n'), /ios_runner_idle_stop_scheduled/);
});

test('a runner connection lost during retention takes the retained runner and its lease down (#3321)', async () => {
  const device = deviceNamed('close-finalize-destination-lost');
  const connections: net.Socket[] = [];
  const destination = net.createServer((socket) => {
    socket.on('error', () => {});
    connections.push(socket);
  });
  await new Promise<void>((resolve) => destination.listen(0, '127.0.0.1', resolve));
  mockGetFreePort.mockResolvedValue((destination.address() as net.AddressInfo).port);
  try {
    const session = await ensureReadyRunner(device);
    await closeRunner(device, true);
    await vi.waitFor(() => assert.equal(connections.length, 1));

    for (const socket of connections) socket.destroy();

    await vi.waitFor(() => assert.equal(readRunnerSessionLiveness(device.id), null), {
      timeout: 5000,
    });
    assert.equal(runnerLeaseExists(device.id), false);
    assert.equal(session.state, 'stopped');
    assert.equal(session.retention, undefined);
  } finally {
    await new Promise<void>((resolve) => destination.close(() => resolve()));
  }
});

/**
 * The release the Apple lifecycle issues for an ordinary (non-shutdown) close: it passes the
 * retain intent once and awaits the runner module's own decision (`lifecycle.test.ts` pins that
 * the lifecycle does exactly this).
 */
async function closeRunner(device: DeviceInfo, retain: boolean): Promise<void> {
  await releaseIosRunnerOnClose(device.id, { retain });
}

/** A command refused with `RUNNER_BUSY`, which is how the runner reports work still draining. */
async function refuseWithRunnerBusy(device: DeviceInfo, session: RunnerSession): Promise<void> {
  mockSendRunnerCommandOnce.mockResolvedValueOnce(
    runnerError({
      code: 'RUNNER_BUSY',
      message: 'The iOS runner is still finishing a previous command that exceeded its watchdog',
    }),
  );
  await assert.rejects(() =>
    executeRunnerCommandWithSession(
      device,
      session,
      { command: 'tap', x: 120, y: 240, appBundleId: 'com.example.demo' },
      '/tmp/runner.log',
      30_000,
    ),
  );
  assert.equal(session.runnerMainThreadBusy, true);
}

/** A served reply stamped idle: the runner reached the main thread, so its work drained. */
async function drainRunnerMainThread(device: DeviceInfo, session: RunnerSession): Promise<void> {
  mockSendRunnerCommandOnce.mockResolvedValueOnce(
    runnerResponse({ tapped: true, runnerMainThreadBusy: false }),
  );
  await executeRunnerCommandWithSession(
    device,
    session,
    { command: 'tap', x: 130, y: 250, appBundleId: 'com.example.demo' },
    '/tmp/runner.log',
    30_000,
  );
}

function deviceNamed(name: string): DeviceInfo {
  return { ...IOS_SIMULATOR, id: `${name}-sim` };
}

function physicalDeviceNamed(name: string): DeviceInfo {
  return { ...deviceNamed(name), kind: 'device', appleOs: 'ios' };
}

function readRunnerLeaseFile(deviceId: string): { keptAfterClose?: boolean } {
  return JSON.parse(
    fs.readFileSync(
      path.join(process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR ?? '', `${deviceId}.json`),
      'utf8',
    ),
  );
}

function runnerLeaseExists(deviceId: string): boolean {
  return fs.existsSync(
    path.join(process.env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR ?? '', `${deviceId}.json`),
  );
}

async function ensureReadyRunner(device: DeviceInfo): Promise<RunnerSession> {
  const session = await ensureRunnerSession(device, {});
  await executeRunnerCommandWithSession(device, session, { command: 'uptime' }, undefined, 1_000);
  await session.listenerWatch?.ready;
  return session;
}

for (const operation of ['abort', 'stop'] as const) {
  test(`global ${operation} cancels a local start waiting for simulator boot`, async () => {
    const device = { ...deviceNamed(`shutdown-boot-${operation}`), booted: false };
    let entered!: () => void;
    const booting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let releaseBoot!: (reason: unknown) => void;
    let bootSignal: AbortSignal | undefined;
    mockRunXcrun.mockImplementation(async (args, options) => {
      if (!args.includes('bootstatus')) return { exitCode: 0, stdout: '', stderr: '' };
      bootSignal = options.signal;
      entered();
      return await new Promise((_resolve, reject) => {
        releaseBoot = reject;
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        });
      });
    });
    const starting = ensureRunnerSession(device, {});
    const canceled = assert.rejects(starting);
    await booting;
    const shutdown =
      operation === 'abort' ? abortAllIosRunnerSessions() : stopAllIosRunnerSessions();
    try {
      assert.equal(bootSignal?.aborted, true);
      await shutdown;
      await canceled;
      assert.equal(mockRunCmdBackground.mock.calls.length, 0);
      assert.equal(readRunnerSessionLiveness(device.id), null);
    } finally {
      releaseBoot(new Error('test cleanup'));
      await Promise.allSettled([starting, shutdown]);
    }
  });
}
