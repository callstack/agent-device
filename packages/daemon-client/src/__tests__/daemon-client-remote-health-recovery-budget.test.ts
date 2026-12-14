// Drive the remote health check and the command on one fake clock, without a real socket.

import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { sendToDaemon } from '../index.ts';

/** The gateway answers 502 until recovery. A sent RPC waits for the client's timeout. */
function remoteGateway(healthyAt = Infinity, afterRecovery?: () => void) {
  const probeTimes: number[] = [];
  const rpcTimes: number[] = [];
  const rpcTimeouts: number[] = [];
  vi.spyOn(http, 'request').mockImplementation(((
    options: { method?: string },
    callback: (res: EventEmitter) => void,
  ) => {
    const req = Object.assign(new EventEmitter(), {
      write: () => {},
      destroy: () => {
        if (options.method === 'POST') rpcTimeouts.push(performance.now());
      },
      end: () => {
        if (options.method === 'POST') {
          rpcTimes.push(performance.now());
          req.emit('finish');
          return;
        }
        probeTimes.push(performance.now());
        const healthy = performance.now() >= healthyAt;
        const res = Object.assign(new EventEmitter(), {
          statusCode: healthy ? 200 : 502,
          resume: () => {},
          setEncoding: () => {},
        });
        process.nextTick(() => {
          callback(res);
          res.emit('end');
          if (healthy) afterRecovery?.();
        });
      },
    });
    return req;
  }) as unknown as typeof http.request);
  return { probeTimes, rpcTimes, rpcTimeouts };
}

/**
 * Moves fake time only once real work (module loads, the mocked reply) has gone quiet, and then
 * straight to the next timer, so no real latency lands on the faked clock. Returns the stop.
 */
function driveFakeTime(): () => Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let driving = true;
  const drive = (async () => {
    while (driving) {
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    }
  })();
  return async () => {
    driving = false;
    await drive;
  };
}

/** `session list`, which has the 90s default budget, against a remote daemon. */
function remoteSessionList() {
  return {
    session: 'default',
    command: 'session',
    positionals: ['list'],
    flags: { daemonBaseUrl: 'http://127.0.0.1:7777/agent-device' },
    meta: { requestId: 'req-remote-budget' },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('a gateway that keeps answering 502 is refused after five seconds without sending', async () => {
  const server = remoteGateway();
  const stopDriving = driveFakeTime();

  try {
    const outcome = await sendToDaemon(remoteSessionList(), { authToken: 'remote-secret' }).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert.ok(outcome instanceof AppError, `unexpected outcome: ${String(outcome)}`);
    assert.equal(outcome.code, 'COMMAND_FAILED');
    assert.equal(outcome.details?.reason, 'remote_daemon_unavailable');
    assert.equal(outcome.details?.dispatched, 'no');
    assert.equal(outcome.details?.attempts, 5);
    assert.equal(outcome.details?.healthRecoveryBudgetMs, 5_000);
    assert.match(String(outcome.details?.hint ?? ''), /agent-device disconnect/);
    assert.deepEqual(server.probeTimes, [0, 1_000, 2_000, 3_000, 4_000]);
    assert.equal(performance.now(), 5_000);
    assert.deepEqual(server.rpcTimes, []);
  } finally {
    await stopDriving();
  }
});

test('a recovered daemon gets only the time left after the health probes', async () => {
  const server = remoteGateway(2_000);
  const stopDriving = driveFakeTime();
  try {
    await expect(sendToDaemon(remoteSessionList())).rejects.toMatchObject({
      details: { reason: 'daemon_transport_timeout', timeoutMs: 90_000 },
    });
    assert.deepEqual(server.rpcTimes, [2_000]);
    assert.deepEqual(server.rpcTimeouts, [90_000]);
  } finally {
    await stopDriving();
  }
});

test('a healthy reply cannot release an expired command after the client resumes', async () => {
  const server = remoteGateway(1_000, () => vi.advanceTimersByTime(89_000));
  const stopDriving = driveFakeTime();
  try {
    await expect(sendToDaemon(remoteSessionList())).rejects.toMatchObject({
      details: { reason: 'remote_daemon_unavailable', dispatched: 'no', attempts: 2 },
    });
    assert.deepEqual(server.rpcTimes, []);
  } finally {
    await stopDriving();
  }
});

test('a handoff just before the reply reserve still uses the original deadline', async () => {
  const server = remoteGateway(0);
  const stopDriving = driveFakeTime();
  let handoffs = 0;
  try {
    await expect(
      sendToDaemon(remoteSessionList(), {
        dispatch: async (send) => {
          if (++handoffs === 2) vi.advanceTimersByTime(74_999);
          return await send();
        },
      }),
    ).rejects.toMatchObject({ details: { reason: 'daemon_transport_timeout' } });
    assert.deepEqual(server.rpcTimes, [74_999]);
    assert.deepEqual(server.rpcTimeouts, [90_000]);
  } finally {
    await stopDriving();
  }
});

test.for([75_000, 90_000])(
  'a handoff delayed by %i ms cannot send without time to finish',
  async (delayMs) => {
    const server = remoteGateway(0);
    const stopDriving = driveFakeTime();
    let handoffs = 0;
    try {
      await expect(
        sendToDaemon(remoteSessionList(), {
          dispatch: async (send) => {
            if (++handoffs === 2) vi.advanceTimersByTime(delayMs);
            return await send();
          },
        }),
      ).rejects.toMatchObject({
        details: { reason: 'remote_daemon_unavailable', dispatched: 'no', attempts: 1 },
      });
      assert.equal(handoffs, 2);
      assert.deepEqual(server.rpcTimes, []);
    } finally {
      await stopDriving();
    }
  },
);

test('aborting the request while the gate re-probes stops the probes', async () => {
  const aborting = new AbortController();
  const server = remoteGateway();
  const stopDriving = driveFakeTime();
  try {
    const outcome = sendToDaemon(remoteSessionList(), {
      authToken: 'remote-secret',
      signal: aborting.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    // Bounded, so a gate that never re-probes fails here instead of hanging the test.
    for (let turn = 0; turn < 10_000 && server.probeTimes.length < 3; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(
      server.probeTimes.length >= 3,
      `the gate re-probed ${server.probeTimes.length} times`,
    );
    aborting.abort();

    assert.ok(isRequestCanceledError(await outcome), 'the abort answers as a cancellation');
    const probesAtAbort = server.probeTimes.length;
    for (let turn = 0; turn < 5; turn += 1) await vi.advanceTimersByTimeAsync(1_000);
    assert.equal(server.probeTimes.length, probesAtAbort, 'no probe follows the abort');
  } finally {
    await stopDriving();
  }
});
