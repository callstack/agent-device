import { test, vi, expect } from 'vitest';
import assert from 'node:assert/strict';
import type { DeviceLease, OutputReservation } from '@agent-device/contracts/device';
import { LimrunCaptureLifecycle, type LimrunCaptureHost } from './capture-lifecycle.ts';
import type {
  LimrunLeaseOwner,
  LimrunRuntimeSession,
  LimrunTunnelStart,
} from './lease-ownership.ts';
import type { NetworkCapture } from './network-har.ts';
import { watchUnhandledRejections } from './lifecycle.fixtures.ts';
import { recordedProducerOutputs } from './producer-outputs.fixtures.ts';

const CAPTURE_REQUEST = { kind: 'capture', hostList: undefined, outputs: undefined } as const;

/** Longer than the lifecycle's budget for a destination tunnel that is still being opened. */
const CAPTURE_OPEN_WAIT_MS = 25_000;

/**
 * A repeat allocation joins the start its owner is already running, within the budget a read or a teardown
 * gives that same handshake.
 */
test('a repeat allocation stops waiting on a destination tunnel that never answers', async () => {
  vi.useFakeTimers();
  const lifecycle = new LimrunCaptureLifecycle(captureHost());
  const owner = ownerWithCapture();
  let joined = false;
  const joining = lifecycle
    .start(owner, { ...CAPTURE_REQUEST, outputs: recordedProducerOutputs() })
    .then(() => {
      joined = true;
    });
  try {
    // Below the budget the join is still waiting: only its expiry ends it, not an early return.
    await vi.advanceTimersByTimeAsync(19_000);
    await Promise.resolve();
    assert.ok(!joined, 'expected the join to keep waiting inside its budget');
    await vi.advanceTimersByTimeAsync(CAPTURE_OPEN_WAIT_MS);
    await joining;
  } finally {
    vi.useRealTimers();
  }

  assert.ok(joined, 'expected the joining allocation to stop waiting on the stalled tunnel');
  // What the stalled start goes on to open stays the owner's to publish, and its teardown's to end: the
  // joiner leaves the capture where the allocation that started it put it.
  assert.equal(owner.capture?.phase, 'starting');
});

/**
 * An `artifacts` read for a capture whose destination tunnel is still being opened answers on the spot:
 * the read has nothing to wait for — the tunnel belongs to the lease's release, and a stalled handshake
 * would otherwise hold the request for the whole open budget to say nothing new.
 */
test('an artifacts read answers at once for a capture whose tunnel is still opening', async () => {
  const lifecycle = new LimrunCaptureLifecycle(captureHost());
  const owner = ownerWithCapture();
  const listed = await Promise.race([
    lifecycle.list(owner.lease.leaseId, owner.capture),
    new Promise<'stalled'>((resolve) => {
      const timer = setTimeout(() => resolve('stalled'), 250);
      timer.unref?.();
    }),
  ] as const);
  assert.equal(listed, undefined);
});

/**
 * A destination tunnel that answers after the release stopped waiting is closed and publishes nothing. The
 * continuation outlives every budget and every caller, so a tunnel that will not close is kept on the record.
 */
test('a tunnel that opens after the teardown gave up is closed without a HAR', async () => {
  await import('./network-har.ts');
  const rejections = watchUnhandledRejections();
  const outputs = recordedProducerOutputs();
  const close = vi.fn(() => {
    throw new Error('capture tunnel refused to close');
  });
  const { promise: opening, resolve: reportOpened } = Promise.withResolvers<LimrunTunnelStart>();
  const lifecycle = new LimrunCaptureLifecycle(captureHost());
  const owner = ownerWithCapture();
  owner.capture = { phase: 'starting', request: CAPTURE_REQUEST, opening };
  const abandoned = {
    phase: 'unavailable',
    reason: 'tunnel-start-failed',
    message: 'the tunnel did not open before the lease ended',
  };
  vi.useFakeTimers();
  try {
    const ended = lifecycle.end(owner);
    await vi.advanceTimersByTimeAsync(CAPTURE_OPEN_WAIT_MS);
    expect(await ended).toEqual(abandoned);

    const output = outputs.reserve('network-har', 'late.har');
    reportOpened({
      tunnel: {
        phase: 'capturing',
        output,
        capture: {
          entries: () => [],
          harEntries: () => [],
          failures: async () => ({ count: 0, truncated: 0 }),
          close,
        },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    // Asserted while the listener is still attached, and after a yield: that is the only window in which a
    // rejection this continuation loosed can be seen at all.
    vi.useRealTimers();
    await rejections.assertIsSilent();
    expect(close).toHaveBeenCalledOnce();
    expect(outputs.committed).toEqual([]);
    expect(output.live()).toBe(false);
    expect(await lifecycle.list(owner.lease.leaseId, undefined)).toEqual({
      ...abandoned,
      closeFailure: 'capture tunnel refused to close',
    });
  } finally {
    vi.useRealTimers();
    rejections.stop();
  }
});

test('an egress route that opens after the teardown gave up is closed without a record', async () => {
  const rejections = watchUnhandledRejections();
  const close = vi.fn(() => {
    throw new Error('egress tunnel refused to close');
  });
  const { promise: opening, resolve: reportOpened } = Promise.withResolvers<LimrunTunnelStart>();
  const lifecycle = new LimrunCaptureLifecycle(captureHost());
  const owner = ownerWithCapture();
  const selectors = ['api.example.com'];
  owner.capture = { phase: 'starting', request: { kind: 'egress', hosts: selectors }, opening };
  vi.useFakeTimers();
  try {
    const ended = lifecycle.end(owner);
    await vi.advanceTimersByTimeAsync(CAPTURE_OPEN_WAIT_MS);
    expect(await ended).toBeUndefined();

    reportOpened({ tunnel: { phase: 'routing', selectors, close } });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await rejections.assertIsSilent();
    expect(close).toHaveBeenCalledOnce();
    expect(await lifecycle.list(owner.lease.leaseId, undefined)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    rejections.stop();
  }
});

test('a read that races the teardown answers with the delivered HAR', async () => {
  const outputs = recordedProducerOutputs();
  const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
  const lifecycle = new LimrunCaptureLifecycle(captureHost());
  const owner = ownerWithCapture();
  const held: NetworkCapture = {
    phase: 'capturing',
    output: outputs.reserve('network-har', 'network.har'),
    capture: {
      entries: () => [],
      harEntries: () => [],
      failures: async () => {
        await gate;
        return { count: 0, truncated: 0 };
      },
      close: () => {},
    },
  };
  owner.capture = held;
  const { leaseId } = owner.lease;

  const readBefore = lifecycle.list(leaseId, held);
  outputs.endLease();
  const ended = lifecycle.end(owner);
  const readDuring = lifecycle.list(leaseId, owner.capture);
  openGate();

  const records = await Promise.all([ended, readBefore, readDuring]);
  expect(outputs.delivered).toHaveLength(1);
  for (const record of records) {
    assert.ok(record?.phase === 'written');
    expect(record.output.artifactId).toBe(outputs.delivered[0]);
    expect(record.output.available()).toBe(true);
  }
});

test('a refused capture record carries the close failure beside the write error', async () => {
  const rejections = watchUnhandledRejections();
  const writeError = new Error('HAR inspection refused');
  const close = vi.fn(() => {
    throw new Error('capture tunnel refused to close');
  });
  const lifecycle = new LimrunCaptureLifecycle(captureHost());
  const owner = ownerWithCapture();
  owner.capture = {
    phase: 'capturing',
    output: recordedProducerOutputs().reserve('network-har', 'refused.har'),
    capture: {
      entries: () => [],
      harEntries: () => [],
      failures: async () => {
        throw writeError;
      },
      close,
    },
  };
  try {
    await expect(lifecycle.end(owner)).rejects.toMatchObject({
      message: 'HAR inspection refused; Capture close failed: capture tunnel refused to close',
      cause: writeError,
    });
    expect(close).toHaveBeenCalledOnce();
    await rejections.assertIsSilent();
  } finally {
    rejections.stop();
  }
});

/**
 * The record limit counts a lease whose owner still holds a capture, so the very same test spares that
 * record and no other. A lease the runtime still holds for an unconfirmed delete, whose capture is already
 * ended, keeps nothing the limit should spare: its record competes for the limit like any released one, and
 * the map cannot grow past it.
 */
test("a released lease's record competes for the limit even while its lease is still held", async () => {
  // The runtime still holds this lease; its owner no longer holds a capture.
  const stillHeld = ownerWithCapture('lease-held-no-capture');
  stillHeld.capture = undefined;
  const lifecycle = new LimrunCaptureLifecycle(captureHost([stillHeld]));
  await lifecycle.end(
    Object.assign(ownerWithCapture(stillHeld.lease.leaseId), {
      capture: { phase: 'unavailable', reason: 'outputs-unavailable' },
    }),
  );
  // Past the limit, with the held lease's record the oldest of them.
  for (let index = 0; index < 33; index += 1) {
    const released = ownerWithCapture(`lease-released-${String(index)}`);
    released.capture = { phase: 'unavailable', reason: 'outputs-unavailable' };
    await lifecycle.end(released);
  }

  // The newest record still answers, and the record of the lease that holds no capture is the one that went.
  expect(await lifecycle.list('lease-released-32', undefined)).toMatchObject({
    reason: 'outputs-unavailable',
  });
  expect(await lifecycle.list(stillHeld.lease.leaseId, undefined)).toBeUndefined();
});

test('a lease without an output port captures nothing and says why', async () => {
  const startTunnel = vi.fn();
  const owner = { ...ownerWithCapture(), capture: undefined };

  await lifecycleWithTunnel(startTunnel).start(owner, CAPTURE_REQUEST);

  expect(owner.capture).toEqual({ phase: 'unavailable', reason: 'outputs-unavailable' });
  expect(startTunnel).not.toHaveBeenCalled();
});

test('a refused reservation is the reason the capture is unavailable, and opens no tunnel', async () => {
  const startTunnel = vi.fn();
  const outputs = recordedProducerOutputs();
  outputs.endLease();
  const owner = { ...ownerWithCapture(), capture: undefined };

  await lifecycleWithTunnel(startTunnel).start(owner, { ...CAPTURE_REQUEST, outputs });

  expect(owner.capture).toEqual({
    phase: 'unavailable',
    reason: 'outputs-unavailable',
    message: 'The lease ended.',
  });
  expect(startTunnel).not.toHaveBeenCalled();
});

test('a tunnel that does not start gives its reservation back', async () => {
  const outputs = recordedProducerOutputs();
  const reserve = outputs.reserve;
  let reservation: OutputReservation | undefined;
  outputs.reserve = (kind, fileName) => (reservation = reserve(kind, fileName));
  const owner = { ...ownerWithCapture(), capture: undefined };

  await lifecycleWithTunnel(async () => {
    throw new Error('tunnel refused');
  }).start(owner, { ...CAPTURE_REQUEST, outputs });

  expect(owner.capture).toEqual({
    phase: 'unavailable',
    reason: 'tunnel-start-failed',
    message: 'tunnel refused',
  });
  expect(reservation?.live()).toBe(false);
});

/** A lifecycle whose leases are live, on an instance that opens its tunnel with `startTunnel`. */
function lifecycleWithTunnel(startTunnel: () => Promise<never>): LimrunCaptureLifecycle {
  const session = { client: { startTunnel } } as unknown as LimrunRuntimeSession;
  return new LimrunCaptureLifecycle({ ...captureHost(), liveSessionOf: () => session });
}

function captureHost(held: readonly LimrunLeaseOwner[] = []): LimrunCaptureHost {
  return {
    liveSessionOf: () => undefined,
    heldOwners: () => held,
  };
}

/**
 * An owner whose lease has a destination tunnel that has not answered, and never will. A case that drives a
 * different lease overrides the id it needs.
 */
function ownerWithCapture(leaseId = 'lease-capture-join'): LimrunLeaseOwner {
  const lease = {
    leaseId,
    tenantId: 'team-a',
    runId: 'run-a',
    backend: 'android-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60_001,
  } satisfies DeviceLease;
  const opening = new Promise<LimrunTunnelStart>(() => {});
  return {
    lease,
    platform: 'android',
    creation: Promise.resolve({ status: 'ready', session: undefined, appAlias: undefined }),
    state: { phase: 'live' },
    rentedInstanceId: undefined,
    session: undefined,
    capture: { phase: 'starting', request: CAPTURE_REQUEST, opening },
    appAlias: undefined,
    deletedInstanceId: undefined,
  } as unknown as LimrunLeaseOwner;
}
