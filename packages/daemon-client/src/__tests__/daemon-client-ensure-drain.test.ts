import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi } from 'vitest';
import { closeLoopbackServer, skipWhenLoopbackUnavailable } from '@agent-device/test-kit';
import { AppError } from '@agent-device/kernel/errors';
import {
  isProcessAlive,
  readHostProcessIdentityObservations,
  type DarwinIdentity,
} from '@agent-device/host-kit/process';
import * as hostProcess from '@agent-device/host-kit/process';
import { finishRegisteredDaemonFixtures } from './registered-daemon-fixture.ts';
import {
  darwinRefusal,
  darwinRefusalEvidence,
  draining,
  launchesFreshDaemonAt,
  okResult,
  registerDaemon,
  startScriptedDaemon,
  stateDirAndPaths,
} from './explicit-lifecycle-fixture.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdDetachedMonitored: vi.fn(),
}));
// An embedded host registered by some other process runs a command that is no daemon entry.
let hostedByAnotherProcess = false;
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  return {
    ...actual,
    readHostProcessIdentityObservations: vi.fn(actual.readHostProcessIdentityObservations),
    readProcessCommand: (pid: number) =>
      hostedByAnotherProcess ? 'node /opt/app/server.js' : actual.readProcessCommand(pid),
    // Darwin's verifier reads the command from the typed observation: replace only the command.
    readDarwinIdentity: (pid: number) => {
      const observed = actual.readDarwinIdentity(pid);
      return hostedByAnotherProcess && observed.outcome === 'observed'
        ? { ...observed, command: 'node /opt/app/server.js' }
        : observed;
    },
  };
});
vi.mock('@agent-device/host-kit/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/retry')>()),
  sleep: vi.fn(),
}));
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { sleep } from '@agent-device/host-kit/retry';
import type { EnsureDaemonOptions } from '@agent-device/contracts/client';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import * as daemonEnsure from '../daemon-client-ensure.ts';
import { ensureProxyUpstreamDaemon } from '../daemon-client-proxy-upstream.ts';

const ensureDaemon = (options: EnsureDaemonOptions) =>
  daemonEnsure.ensureDaemon(options, captureHostEnvironment(process));

// A daemon that accepted a quiesce request is leaving by itself. These tests give the drain a
// virtual clock that starts when the daemon says `draining`, so a drain of any length costs no real
// time, and watch which signals the client sends while it waits.

const spawn = vi.mocked(runCmdDetachedMonitored);
const actualRetry = await vi.importActual<typeof import('@agent-device/host-kit/retry')>(
  '@agent-device/host-kit/retry',
);
const actualProcess = await vi.importActual<typeof import('@agent-device/host-kit/process')>(
  '@agent-device/host-kit/process',
);
const realNow = Date.now.bind(Date);
const actualKill = process.kill.bind(process);

// What the old retirement waited before it escalated to SIGKILL; a healthy drain may outlast it.
const OLD_GRACE_MS = 3_000;
// `DRAIN_DEADLINE_MS` in `daemon-client-ensure.ts`.
const DRAIN_DEADLINE_MS = 60_000;

afterEach(async () => {
  hostedByAnotherProcess = false;
  vi.restoreAllMocks();
  spawn.mockReset();
  vi.mocked(sleep).mockReset();
  vi.mocked(readHostProcessIdentityObservations).mockImplementation(
    actualProcess.readHostProcessIdentityObservations,
  );
  await finishRegisteredDaemonFixtures();
});

type VirtualDrain = {
  /** Virtual milliseconds since the daemon answered `draining`. */
  elapsedMs: () => number;
  /** Starts the clock; called by the stand-in daemon as it answers. */
  begin: (leavesAfterMs: number | undefined) => void;
  /** Ends the virtual phase and returns to the real clock. */
  end: () => void;
  signals: Array<{ signal: NodeJS.Signals | number; atMs: number }>;
};

/**
 * Time only moves while the client waits for the drain, and signals to \`pid\` are recorded with the
 * virtual time they arrived at. \`leavesAfterMs\` is when the daemon finishes leaving by itself.
 */
function installVirtualDrain(pid: () => number, closingForMs?: number): VirtualDrain {
  let virtual = false;
  // The fixture holds this child lifetime until it exits or is signaled; later probes use the host.
  let drainIdentity: ReturnType<typeof readHostProcessIdentityObservations> | undefined;
  vi.mocked(readHostProcessIdentityObservations).mockImplementation((pids) => {
    const selected = [...pids];
    if (virtual && drainIdentity && selected.length === 1 && selected[0] === pid())
      return drainIdentity;
    return actualProcess.readHostProcessIdentityObservations(selected);
  });
  let now = 0;
  let startedAt = 0;
  let leavesAt: number | undefined;
  const signals: VirtualDrain['signals'] = [];
  const begin: VirtualDrain['begin'] = (leavesAfterMs) => {
    drainIdentity = actualProcess.readHostProcessIdentityObservations([pid()]);
    now = realNow();
    startedAt = now;
    leavesAt = leavesAfterMs === undefined ? undefined : now + leavesAfterMs;
    virtual = true;
  };
  vi.spyOn(Date, 'now').mockImplementation(() => (virtual ? now : realNow()));
  vi.mocked(sleep).mockImplementation(async (ms: number) => {
    if (!virtual) return await actualRetry.sleep(ms);
    now += ms;
    if (leavesAt !== undefined && now >= leavesAt) {
      leavesAt = undefined;
      actualKill(pid(), 'SIGTERM');
      await waitForExit(pid());
      virtual = false;
    }
  });
  vi.spyOn(process, 'kill').mockImplementation(((
    target: number,
    signal?: NodeJS.Signals | number,
  ) => {
    // A daemon that is already closing ignores SIGTERM: its close is running and takes this long.
    if (target === pid() && signal === 'SIGTERM' && closingForMs !== undefined && !virtual) {
      signals.push({ signal, atMs: 0 });
      begin(closingForMs);
      return true;
    }
    if (target === pid() && signal !== undefined && signal !== 0) {
      signals.push({ signal, atMs: now - startedAt });
      virtual = false;
    }
    return actualKill(target, signal ?? 'SIGTERM');
  }) as typeof process.kill);
  return {
    elapsedMs: () => now - startedAt,
    begin,
    end: () => {
      virtual = false;
    },
    signals,
  };
}

async function waitForExit(pid: number): Promise<void> {
  for (let polls = 0; isProcessAlive(pid) && polls < 500; polls += 1) {
    await actualRetry.sleep(10);
  }
}

async function withLoopback(t: { skip: (note: string) => void }): Promise<boolean> {
  return !(await skipWhenLoopbackUnavailable(t));
}

test('a drain that outlasts the old kill window is waited out, not signaled', async (t) => {
  if (!(await withLoopback(t))) return;
  const { stateDir, paths } = stateDirAndPaths();
  let childPid = 0;
  const drain = installVirtualDrain(() => childPid);
  const stale = await startScriptedDaemon(draining, { afterRpc: () => drain.begin(5_000) });
  const fresh = await startScriptedDaemon(okResult({}));
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  childPid = child.pid;
  launchesFreshDaemonAt(spawn, paths, fresh.port);

  try {
    const connection = await ensureDaemon({ stateDir, daemonTransport: 'http' });

    assert.equal(connection.started, true);
    assert.ok(drain.elapsedMs() >= 5_000, 'the drain ran for 5 virtual seconds');
    assert.ok(drain.elapsedMs() > OLD_GRACE_MS);
    assert.deepEqual(drain.signals, [], 'the client signaled nothing while the daemon drained');
    assert.equal(isProcessAlive(childPid), false, 'the daemon left by itself');
    assert.equal(spawn.mock.calls.length, 1, 'its successor started after it left');
  } finally {
    await closeLoopbackServer(stale.server);
    await closeLoopbackServer(fresh.server);
  }
});

test('a daemon still running past the deadline that answers no probe is force-retired', async (t) => {
  if (!(await withLoopback(t))) return;
  const { stateDir, paths } = stateDirAndPaths();
  let childPid = 0;
  const drain = installVirtualDrain(() => childPid);
  // A draining daemon has closed its servers, so it answers no liveness probe.
  const stale = await startScriptedDaemon(draining, {
    afterRpc: () => {
      drain.begin(undefined);
      void closeLoopbackServer(stale.server);
    },
  });
  const fresh = await startScriptedDaemon(okResult({}));
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  childPid = child.pid;
  launchesFreshDaemonAt(spawn, paths, fresh.port);

  try {
    const started: Array<[string, number | undefined]> = [];
    const connection = await ensureDaemon({
      stateDir,
      daemonTransport: 'http',
      onStart: (reason, previous) => started.push([reason, previous?.pid]),
    });

    assert.equal(connection.started, true);
    // Force-retired for outlasting its drain, it was never shown idle: reported as a missing daemon.
    assert.deepEqual(started, [['missing', childPid]]);
    assert.equal(drain.signals.length > 0, true, 'the stuck daemon was signaled');
    assert.ok(
      drain.signals.every(({ atMs }) => atMs >= DRAIN_DEADLINE_MS),
      `no signal before the deadline: ${JSON.stringify(drain.signals)}`,
    );
    assert.equal(isProcessAlive(childPid), false);
    assert.equal(spawn.mock.calls.length, 1);
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

// A closing daemon stops listening first and removes its registration last, so a second client
// finds a live registered process that refuses connections.
test('a compatible daemon that is closing is waited for, not killed, by another client', async (t) => {
  if (!(await withLoopback(t))) return;
  const { stateDir, paths } = stateDirAndPaths();
  let childPid = 0;
  const closingForMs = 30_000;
  const closing = installVirtualDrain(() => childPid, closingForMs);
  const closed = await startScriptedDaemon(okResult({}));
  await closeLoopbackServer(closed.server);
  const fresh = await startScriptedDaemon(okResult({}));
  const { child } = await registerDaemon(paths, { httpPort: closed.port });
  childPid = child.pid;
  launchesFreshDaemonAt(spawn, paths, fresh.port);

  try {
    const connection = await ensureDaemon({ stateDir, daemonTransport: 'http' });

    assert.equal(connection.started, true);
    assert.deepEqual(
      closing.signals.map(({ signal }) => signal),
      ['SIGTERM'],
      'asked to leave once, never killed',
    );
    assert.ok(closing.elapsedMs() >= closingForMs, 'the close ran its full length');
    assert.equal(isProcessAlive(childPid), false, 'the daemon left by itself');
    assert.equal(spawn.mock.calls.length, 1, 'its successor started after it left');
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

// A drain that never finishes while the daemon keeps serving: it accepted the request but is stuck.
test('a daemon still running past the deadline that answers a probe is left alone', async (t) => {
  if (!(await withLoopback(t))) return;
  const { stateDir, paths } = stateDirAndPaths();
  let childPid = 0;
  const drain = installVirtualDrain(() => childPid);
  const stale = await startScriptedDaemon(draining, { afterRpc: () => drain.begin(undefined) });
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  childPid = child.pid;

  try {
    await assert.rejects(ensureDaemon({ stateDir, daemonTransport: 'http' }), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'daemon-drain-timeout');
      assert.match(String(error.details?.hint), /agent-device daemon stop/);
      return true;
    });
    assert.deepEqual(drain.signals, []);
    assert.equal(isProcessAlive(childPid), true);
    assert.equal(spawn.mock.calls.length, 0);
    drain.end();
  } finally {
    await closeLoopbackServer(stale.server);
  }
});

// The escalation route: a daemon still running at the drain deadline that answers no probe gets force
// retired. A connect the HOST refused is not a missed probe, so this route names the sandbox instead.
test('a drain that outlives the deadline with a probe the host refused signals nothing', async (t) => {
  if (!(await withLoopback(t))) return;
  const { stateDir, paths } = stateDirAndPaths();
  let childPid = 0;
  const drain = installVirtualDrain(() => childPid);
  const stale = await startScriptedDaemon(draining, {
    afterRpc: () => {
      drain.begin(undefined);
      void closeLoopbackServer(stale.server);
    },
  });
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  childPid = child.pid;
  const liveness = await import('../daemon-client-liveness-probe.ts');
  vi.spyOn(liveness, 'answersLivenessProbe').mockResolvedValue({
    reachable: false,
    denial: { errno: 'EPERM', transport: 'socket', port: stale.port },
  });

  try {
    await assert.rejects(ensureDaemon({ stateDir, daemonTransport: 'http' }), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'daemon-connect-denied');
      assert.equal(error.details?.errno, 'EPERM');
      return true;
    });

    assert.deepEqual(drain.signals, []);
    assert.equal(isProcessAlive(childPid), true);
    assert.equal(spawn.mock.calls.length, 0);
  } finally {
    drain.end();
  }
});

test('an embedded host that outlives the deadline and answers no probe is never signaled', async (t) => {
  if (!(await withLoopback(t))) return;
  const { stateDir, paths } = stateDirAndPaths();
  let childPid = 0;
  const drain = installVirtualDrain(() => childPid);
  const stale = await startScriptedDaemon(draining, {
    afterRpc: () => {
      drain.begin(undefined);
      void closeLoopbackServer(stale.server);
    },
  });
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  childPid = child.pid;
  hostedByAnotherProcess = true;

  await assert.rejects(ensureDaemon({ stateDir, daemonTransport: 'http' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'daemon-drain-timeout');
    return true;
  });

  assert.deepEqual(drain.signals, []);
  assert.equal(isProcessAlive(childPid), true);
  assert.equal(spawn.mock.calls.length, 0);
  drain.end();
});

const startupDetailsOf = (error: unknown) =>
  (error as { details?: Record<string, unknown> }).details;
// The strict observation under test answers one typed read; the real verifier consumes it.
// Stubbing the read keeps the verifier's own gates in the test; stubbing the verifier would
// stub away the very checks this test is named for.
const answerObservation = (answer: DarwinIdentity) =>
  vi.spyOn(hostProcess, 'readDarwinIdentity').mockReturnValue(answer);
const refusedObservation: DarwinIdentity = { outcome: 'unanswered', failure: darwinRefusal };
const mismatchedObservation: DarwinIdentity = {
  outcome: 'observed',
  state: 'S',
  startTime: 'macos:1760000000:1',
  command: 'vim src/daemon.ts',
};

test.skipIf(process.platform !== 'darwin')(
  'the strict observation gates both Darwin grants',
  async (t) => {
    if (!(await withLoopback(t))) return;
    const { stateDir, paths } = stateDirAndPaths();
    const stand = await startScriptedDaemon(okResult({}));
    const { child } = await registerDaemon(paths, { httpPort: stand.port });
    const upstream = () =>
      ensureProxyUpstreamDaemon({ stateDir, host: captureHostEnvironment(process) });
    try {
      assert.ok(await upstream(), 'the real observation grants the reuse');
      const observation = answerObservation(refusedObservation);
      await assert.rejects(upstream(), (error: unknown) => {
        assert.deepEqual(startupDetailsOf(error)?.identityUnavailable, darwinRefusalEvidence);
        return true;
      });
      assert.ok(fs.existsSync(paths.infoPath), 'the registration is kept');
      assert.ok(isProcessAlive(child.pid), 'and is not signaled');
      observation.mockReturnValue(mismatchedObservation);
      await assert.rejects(upstream(), (error: unknown) => {
        // An observed lifetime that answers something else is unproven, not unavailable.
        assert.equal(startupDetailsOf(error)?.reason, 'daemon_registration_unproven');
        assert.equal(startupDetailsOf(error)?.identityUnavailable, undefined);
        return true;
      });
    } finally {
      await closeLoopbackServer(stand.server);
    }

    for (const denied of [true, false]) {
      const { stateDir, paths } = stateDirAndPaths();
      const stand = await startScriptedDaemon(okResult({}));
      launchesFreshDaemonAt(spawn, paths, stand.port);
      answerObservation(denied ? refusedObservation : mismatchedObservation);
      try {
        await assert.rejects(
          ensureDaemon({ stateDir, daemonTransport: 'http' }),
          (error: unknown) => {
            const details = startupDetailsOf(error);
            assert.equal(details?.kind, 'daemon_startup_failed');
            assert.equal(details?.infoPath, paths.infoPath);
            assert.deepEqual(details?.cleanupResults, []);
            assert.ok(details?.phases && details?.metadataState);
            if (denied) {
              assert.equal(details?.reason, 'startup-identity-unavailable');
              assert.deepEqual(details?.identityUnavailable, darwinRefusalEvidence);
              const hint = String(details?.hint);
              assert.doesNotMatch(hint, /overloaded|sandbox|escalat|bypass|privile/i);
            } else {
              assert.equal(details?.reason, 'daemon_registration_unproven');
            }
            return true;
          },
        );
        const launchedPid = spawn.mock.results.at(-1)?.value?.pid as number;
        assert.ok(isProcessAlive(launchedPid), 'the uncertain launch is not retired');
      } finally {
        await closeLoopbackServer(stand.server);
      }
    }
  },
);
