import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { AppError } from '@agent-device/kernel/errors';
import { isProcessAlive } from '@agent-device/host-kit/process';
import { finishRegisteredDaemonFixtures } from './registered-daemon-fixture.ts';
import {
  busy,
  createDaemonLeaver,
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
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { withEnsuredDaemon } from '../daemon-client-ensuring.ts';
import { daemonNotRunningError } from '../daemon-lifecycle-errors.ts';
import { createEnsuredDaemonTransport, type sendToDaemon } from '../index.ts';
import * as ensureModule from '../daemon-client-ensure.ts';

// The CLI and MCP reach the daemon through `withEnsuredDaemon`. The transport underneath is a
// recorder, so what these tests read is the context each request was handed — which ensuring passes
// through unchanged, since every request attaches — and what ensuring did to the state directory
// before it.

const spawn = vi.mocked(runCmdDetachedMonitored);

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  spawn.mockReset();
  await finishRegisteredDaemonFixtures();
});

function recordingTransport() {
  const sent: Array<{
    command: string;
    /** The exact context object the caller passed, proving ensuring hands it over unchanged. */
    context: unknown;
  }> = [];
  const transport: typeof sendToDaemon = async (req, context) => {
    sent.push({ command: req.command, context });
    return { ok: true, data: {} };
  };
  return { sent, transport };
}

function request(command: string, flags: Record<string, unknown>) {
  return { session: 'default', command, positionals: [], flags } as Parameters<
    typeof sendToDaemon
  >[0];
}

test('the first request ensures a missing daemon once and every request attaches to it', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const fresh = await startScriptedDaemon(okResult({}));
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);
  const flags = { stateDir, daemonTransport: 'http' };

  try {
    assert.equal(spawn.mock.calls.length, 0, 'building the transport starts nothing');
    await ensuring(request('devices', flags));
    await ensuring(request('snapshot', flags));

    assert.equal(spawn.mock.calls.length, 1);
    assert.deepEqual(sent, [
      { command: 'devices', context: undefined },
      { command: 'snapshot', context: undefined },
    ]);
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

test('an idle incompatible daemon is replaced, and the replacement is reported', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const leaver = createDaemonLeaver();
  const stale = await startScriptedDaemon(draining, { afterRpc: leaver.leave });
  const fresh = await startScriptedDaemon(okResult({}));
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  leaver.pid = child.pid;
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const { sent, transport } = recordingTransport();
  const replaced: Array<{ stateDir: string; pid: number; reason: string }> = [];
  const ensuring = withEnsuredDaemon(transport, {
    onReplaced: (event) =>
      replaced.push({ stateDir: event.stateDir, pid: event.previous.pid, reason: event.reason }),
  });

  try {
    await ensuring(request('devices', { stateDir, daemonTransport: 'http' }));

    assert.deepEqual(replaced, [
      { stateDir: paths.baseDir, pid: child.pid, reason: 'incompatible' },
    ]);
    assert.deepEqual(sent[0]?.context, undefined, 'ensuring hands the caller context through');
    assert.deepEqual(leaver.clientSignals, [], 'the client signaled nothing');
  } finally {
    await closeLoopbackServer(stale.server);
    await closeLoopbackServer(fresh.server);
  }
});

test('a busy incompatible daemon fails the request before it is sent and keeps running', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const stale = await startScriptedDaemon(
    busy({ inFlightRequests: 0, sessions: 1, repairSessions: 0, leases: 0 }),
  );
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);

  try {
    const failure = await ensuring(request('devices', { stateDir, daemonTransport: 'http' })).then(
      () => assert.fail('expected the request to be refused'),
      (error: unknown) => error,
    );

    assert.ok(failure instanceof AppError);
    assert.equal(failure.details?.reason, 'daemon-busy');
    assert.deepEqual(sent, []);
    assert.equal(isProcessAlive(child.pid), true);
    assert.equal(spawn.mock.calls.length, 0);
  } finally {
    await closeLoopbackServer(stale.server);
  }
});

test('a remote connection passes through untouched by ensuring', async () => {
  const { stateDir } = stateDirAndPaths();
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);

  await ensuring(request('devices', { stateDir, daemonBaseUrl: 'http://127.0.0.1:1' }));
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'http://127.0.0.1:1');
  await ensuring(request('snapshot', { stateDir }));

  assert.deepEqual(sent, [
    { command: 'devices', context: undefined },
    { command: 'snapshot', context: undefined },
  ]);
  assert.equal(spawn.mock.calls.length, 0);
});

test('a one-shot replay on its own private daemon passes through, an explicit state dir does not', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const fresh = await startScriptedDaemon(okResult({}));
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);

  try {
    await ensuring(request('replay', { daemonTransport: 'http' }));
    assert.deepEqual(sent, [{ command: 'replay', context: undefined }]);
    assert.equal(spawn.mock.calls.length, 0);

    await ensuring(request('replay', { stateDir, daemonTransport: 'http' }));
    assert.equal(sent[1]?.command, 'replay');
    assert.equal(spawn.mock.calls.length, 1);
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

test('a daemon that disappears between requests is ensured again before the next one is sent', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const fresh = await startScriptedDaemon(okResult({}));
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const sent: string[] = [];
  let daemonGone = false;
  const transport: typeof sendToDaemon = async (req) => {
    if (daemonGone) {
      daemonGone = false;
      throw daemonNotRunningError(stateDir);
    }
    sent.push(req.command);
    return { ok: true, data: {} };
  };
  const ensuring = withEnsuredDaemon(transport);
  const flags = { stateDir, daemonTransport: 'http' };

  try {
    await ensuring(request('devices', flags));
    assert.equal(spawn.mock.calls.length, 1);

    daemonGone = true;
    await finishRegisteredDaemonFixtures();
    launchesFreshDaemonAt(spawn, paths, fresh.port);
    await ensuring(request('snapshot', flags));

    assert.deepEqual(sent, ['devices', 'snapshot']);
    assert.equal(spawn.mock.calls.length, 2, 'the second ensure started a daemon again');
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

test('a registered daemon that answers nothing is replaced and reported as unreachable', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const stale = createServer((req) => req.socket.destroy());
  const stalePort = await listenOnLoopback(stale);
  t.onTestFinished(() => closeLoopbackServer(stale));
  const fresh = await startScriptedDaemon(okResult({}));
  t.onTestFinished(() => closeLoopbackServer(fresh.server));
  const { child } = await registerDaemon(paths, { httpPort: stalePort });
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const { transport } = recordingTransport();
  const replaced: string[] = [];
  const ensuring = withEnsuredDaemon(transport, {
    onReplaced: (event) => replaced.push(`${event.reason}:${event.previous.pid}`),
  });

  await ensuring(request('devices', { stateDir, daemonTransport: 'http' }));

  assert.deepEqual(replaced, [`unreachable:${child.pid}`]);
});

test('a failed ensure is retried by the next request instead of being remembered', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const stale = await startScriptedDaemon(
    busy({ inFlightRequests: 1, sessions: 0, repairSessions: 0, leases: 0 }),
  );
  const fresh = await startScriptedDaemon(okResult({}));
  const { child } = await registerDaemon(paths, {
    httpPort: stale.port,
    version: '0.0.0-stale',
    capabilities: ['quiesce'],
  });
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);
  const flags = { stateDir, daemonTransport: 'http' };

  try {
    await assert.rejects(
      ensuring(request('devices', flags)),
      (error: unknown) => error instanceof AppError && error.details?.reason === 'daemon-busy',
    );
    assert.deepEqual(sent, []);

    // The busy daemon goes away; the same transport ensures again rather than replaying the failure.
    await finishRegisteredDaemonFixtures();
    assert.equal(isProcessAlive(child.pid), false);
    launchesFreshDaemonAt(spawn, paths, fresh.port);
    await ensuring(request('devices', flags));

    assert.deepEqual(sent, [{ command: 'devices', context: undefined }]);
  } finally {
    await closeLoopbackServer(stale.server);
    await closeLoopbackServer(fresh.server);
  }
});

test('concurrent first requests share one ensure through the CLI and MCP transport', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const fresh = await startScriptedDaemon(okResult({ via: 'fresh' }));
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const firstHost = createTestHostEnvironment();
  const secondHost = createTestHostEnvironment();
  const ensuring = createEnsuredDaemonTransport({ host: firstHost });
  const secondEnsuring = createEnsuredDaemonTransport({ host: secondHost });
  const flags = { stateDir, daemonTransport: 'http' };
  const ensure = vi.spyOn(ensureModule, 'ensureDaemon');

  try {
    const responses = await Promise.all([
      ensuring(request('devices', flags)),
      ensuring(request('snapshot', flags)),
    ]);

    assert.deepEqual(responses, [
      { ok: true, data: { via: 'fresh' } },
      { ok: true, data: { via: 'fresh' } },
    ]);
    assert.equal(ensure.mock.calls.length, 1, 'one ensure for both requests');
    assert.equal(ensure.mock.calls[0]?.[1], firstHost);
    assert.deepEqual(await secondEnsuring(request('devices', flags)), {
      ok: true,
      data: { via: 'fresh' },
    });
    assert.equal(ensure.mock.calls.length, 2, 'a separate transport ensures again');
    assert.equal(ensure.mock.calls[1]?.[1], secondHost);
    assert.equal(spawn.mock.calls.length, 1, 'both transports reuse one daemon');
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

test('a failed attach checks admission again before restarting the daemon', async () => {
  const { stateDir } = stateDirAndPaths();
  let admitted = false;
  let closing = false;
  const ensure = vi.spyOn(ensureModule, 'ensureDaemon').mockImplementation(async () => {
    assert.equal(admitted, true);
    return undefined as never;
  });
  const send = vi.fn(async () => {
    assert.equal(admitted, false);
    closing = true;
    throw daemonNotRunningError(stateDir);
  });
  const ensuring = withEnsuredDaemon(send, {
    admit: async (start) => {
      if (closing) {
        throw new AppError('COMMAND_FAILED', 'Connection closed.', { reason: 'connection_closed' });
      }
      admitted = true;
      try {
        return await start();
      } finally {
        admitted = false;
      }
    },
  });

  await assert.rejects(ensuring(request('open', { stateDir })), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'connection_closed');
    return true;
  });
  assert.equal(ensure.mock.calls.length, 1);
  assert.equal(send.mock.calls.length, 1);
});

test('a request canceled before it starts does not start a daemon', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { stateDir, paths } = stateDirAndPaths();
  const fresh = await startScriptedDaemon(okResult({}));
  launchesFreshDaemonAt(spawn, paths, fresh.port);
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);
  const canceled = AbortSignal.abort();

  try {
    const signal = { signal: canceled } as const;
    await ensuring(request('devices', { stateDir, daemonTransport: 'http' }), signal);

    assert.equal(spawn.mock.calls.length, 0, 'a caller that has given up starts nothing');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.command, 'devices');
    assert.strictEqual(sent[0]?.context, signal);
  } finally {
    await closeLoopbackServer(fresh.server);
  }
});

test('a request canceled while the daemon is being ensured settles at once and sends nothing', async () => {
  const { stateDir } = stateDirAndPaths();
  let finishEnsure: () => void = () => {};
  const ensure = vi.spyOn(ensureModule, 'ensureDaemon').mockImplementation(
    async () =>
      await new Promise((resolve) => {
        finishEnsure = () => resolve(undefined as never);
      }),
  );
  const { sent, transport } = recordingTransport();
  const ensuring = withEnsuredDaemon(transport);
  const controller = new AbortController();

  const pending = ensuring(request('devices', { stateDir, daemonTransport: 'http' }), {
    signal: controller.signal,
  });
  await vi.waitFor(() => assert.equal(ensure.mock.calls.length, 1));
  controller.abort();

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'request_canceled');
    assert.equal(error.details?.dispatched, 'no');
    return true;
  });
  finishEnsure();
  // Let anything the finished ensure would trigger run before checking that nothing was sent.
  await setImmediate();
  assert.deepEqual(sent, []);
});

test('cancellation during a failed attach leaves recovery to the next live request', async () => {
  const { stateDir } = stateDirAndPaths();
  const ensure = vi.spyOn(ensureModule, 'ensureDaemon').mockResolvedValue(undefined as never);
  const controller = new AbortController();
  const ensuring = withEnsuredDaemon(async (req) => {
    if (req.command === 'snapshot') {
      controller.abort();
      throw daemonNotRunningError(stateDir);
    }
    return { ok: true, data: {} };
  });

  await assert.rejects(
    ensuring(request('snapshot', { stateDir }), { signal: controller.signal }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'request_canceled' &&
      error.details?.dispatched === 'no',
  );
  await setImmediate();
  assert.equal(ensure.mock.calls.length, 1);

  await ensuring(request('devices', { stateDir }));
  assert.equal(ensure.mock.calls.length, 2);
});
