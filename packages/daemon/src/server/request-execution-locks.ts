import {
  heldKeyedLockKeys,
  withKeyedLock,
  withKeyedLockHolder,
  type KeyedLockHolder,
} from '@agent-device/kernel/keyed-lock';
import { hostDeviceIdOf } from '@agent-device/kernel/device';
import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { sessionExecutionLockKey, type RequestExecutionLockKey } from './request-binding.ts';
import type { WithSessionExecutionLock } from '../core/session-store.ts';

const REQUEST_EXECUTION_REASONS = {
  // Another request is using the device while this request holds another device of the same host;
  // run the step as its own request.
  deviceLockBusy: { reason: 'DEVICE_EXECUTION_LOCK_BUSY' },
  // The request waited until shortly before its deadline for an earlier request on the same session or
  // device, which was still running. Nothing was sent to the device. `details.keyKind` is `session`
  // or `device` and `details.waitedMs` is the time spent waiting. The earlier request keeps running;
  // retry after it finishes.
  requestLockTimeout: { reason: 'request_lock_timeout' },
} as const satisfies ReasonTable<'request execution'>;

/**
 * How long before the request deadline a queued request gives up. The typed refusal must settle
 * before the request's own deadline fires, which would replace it with a bare deadline error.
 */
const LOCK_WAIT_DEADLINE_MARGIN_MS = 250;

export type RequestExecutionLocks = {
  run<T>(task: () => Promise<T>): Promise<T>;
  retainDevice(deviceId: string): Promise<void>;
};

/**
 * Owns the stable execution locks for one request and any device lock discovered
 * after admission. Dynamic device retention is used by a fresh replay whose
 * first open cannot select its device during advisory preflight.
 */
export function createRequestExecutionLocks(params: {
  locks: Map<string, Promise<unknown>>;
  initialKeys: RequestExecutionLockKey[];
  scope?: Readonly<{ signal: AbortSignal }>;
  /** The request's absolute deadline. A request still queued for a lock then gives up. */
  waitDeadlineMs?: () => number | undefined;
}): RequestExecutionLocks {
  const { locks, initialKeys, scope, waitDeadlineMs } = params;
  const beginWait = () => beginLockWait(scope?.signal, waitDeadlineMs?.());
  let holder: KeyedLockHolder | undefined;
  let running = false;
  const retained: Array<Readonly<{ key: RequestExecutionLockKey; acquiredAtMs: number }>> = [];

  return {
    run: async (task) => {
      if (running) {
        throw new Error('Request execution locks cannot run the same scope concurrently.');
      }
      running = true;
      // What the requests this one is nested in hold (a batch step runs inside its batch). Its own
      // initial keys are taken in sorted order, waiting for each in turn.
      const heldOutside = heldRequestLockKeys(locks);
      const wait = beginWait();
      try {
        return await withRequestExecutionLockKeys(
          locks,
          initialKeys,
          async () => {
            const acquiredAtMs = wait.acquired(initialKeys);
            try {
              return await withKeyedLockHolder(async (taken) => {
                holder = taken;
                return await task();
              });
            } finally {
              recordLockRelease(initialKeys, acquiredAtMs);
              for (const hold of retained.splice(0))
                recordLockRelease([hold.key], hold.acquiredAtMs);
            }
          },
          wait.signal,
          (key) => {
            wait.waitingFor(key);
            assertSameHostLockFree(locks, key, heldOutside);
          },
        );
      } catch (error) {
        throw wait.failure(error);
      } finally {
        wait.end();
        holder = undefined;
        running = false;
      }
    },
    retainDevice: async (deviceId) => {
      if (!holder) {
        throw new Error('A device execution lock can only be retained by a running request.');
      }
      const key = `device:${deviceId}` as const;
      assertSameHostLockFree(locks, key, heldRequestLockKeys(locks));
      const wait = beginWait();
      wait.waitingFor(key);
      try {
        const alreadyHeld = heldRequestLockKeys(locks).includes(key);
        await holder.hold(locks, key, wait.signal);
        const acquiredAtMs = wait.acquired(alreadyHeld ? [] : [key]);
        if (!alreadyHeld) retained.push({ key, acquiredAtMs });
      } catch (error) {
        throw wait.failure(error);
      } finally {
        wait.end();
      }
    },
  };
}

type LockWait = {
  signal: AbortSignal | undefined;
  waitingFor(key: RequestExecutionLockKey): void;
  /** Ends the bounded wait once `keys` are held and records how long it took. */
  acquired(keys: readonly RequestExecutionLockKey[]): number;
  /** The typed refusal when the deadline ended the wait, else `error` unchanged. */
  failure(error: unknown): unknown;
  end(): void;
};

/**
 * Bounds one lock acquisition by the request's absolute deadline, less
 * {@link LOCK_WAIT_DEADLINE_MARGIN_MS}. Only a queued waiter gives up: a free or re-entered lock is
 * taken before the timer can fire, and the timer is cleared once the keys are held, so neither the
 * active holder nor this request's own work after acquisition is ever interrupted.
 */
function beginLockWait(signal: AbortSignal | undefined, deadlineMs: number | undefined): LockWait {
  const startedAtMs = Date.now();
  let waitingFor: RequestExecutionLockKey | undefined;
  const expiry = new AbortController();
  const expired = Symbol('request lock wait expired');
  const timer =
    deadlineMs === undefined || !Number.isFinite(deadlineMs)
      ? undefined
      : setTimeout(
          () => expiry.abort(expired),
          Math.max(0, deadlineMs - LOCK_WAIT_DEADLINE_MARGIN_MS - startedAtMs),
        );
  timer?.unref();
  const end = () => clearTimeout(timer);
  return {
    signal:
      timer && signal ? AbortSignal.any([signal, expiry.signal]) : timer ? expiry.signal : signal,
    waitingFor: (key) => (waitingFor = key),
    acquired: (keys) => {
      end();
      const acquiredAtMs = Date.now();
      if (keys.length > 0) {
        emitDiagnostic({
          phase: 'request_lock_acquired',
          durationMs: acquiredAtMs - startedAtMs,
          data: { keyKinds: keys.map(lockKeyKind) },
        });
      }
      return acquiredAtMs;
    },
    failure: (error) => {
      if (error !== expired) return error;
      const waitedMs = Date.now() - startedAtMs;
      const keyKind = waitingFor ? lockKeyKind(waitingFor) : 'session';
      emitDiagnostic({
        level: 'warn',
        phase: 'request_lock_timeout',
        durationMs: waitedMs,
        data: { keyKind },
      });
      return requestLockTimeout(keyKind, waitedMs);
    },
    end,
  };
}

function lockKeyKind(key: RequestExecutionLockKey): 'session' | 'device' {
  return key.startsWith('device:') ? 'device' : 'session';
}

function recordLockRelease(keys: readonly RequestExecutionLockKey[], acquiredAtMs: number): void {
  if (keys.length === 0) return;
  emitDiagnostic({ phase: 'request_lock_released', durationMs: Date.now() - acquiredAtMs });
}

function requestLockTimeout(keyKind: 'session' | 'device', waitedMs: number): AppError {
  return discloseDispatch(
    new AppError(
      'DEVICE_IN_USE',
      `Another request on this ${keyKind} was still running after this request waited ${waitedMs}ms for it.`,
      {
        reason: REQUEST_EXECUTION_REASONS.requestLockTimeout.reason,
        keyKind,
        waitedMs,
        hint: 'This request was not sent to the device. Retry it after the other request finishes.',
      },
    ),
    'no',
  );
}

function heldRequestLockKeys(locks: Map<string, Promise<unknown>>): RequestExecutionLockKey[] {
  return heldKeyedLockKeys(locks) as RequestExecutionLockKey[];
}

/**
 * Whether the request already holds a lock on `deviceId`'s host or one of its app devices
 * (ADR 0035). Waiting for a second lock on the same host while holding one could cross another
 * request that does the same in the other order: replays on two apps of one Mac that each close
 * their app and open the other's, or a replay that leaves its app for the whole Mac while a fresh
 * open holds the Mac and waits for that app. Such a lock is taken only while it is free.
 */
function assertSameHostLockFree(
  locks: Map<string, Promise<unknown>>,
  key: RequestExecutionLockKey,
  heldKeys: readonly RequestExecutionLockKey[],
): void {
  // A held key re-enters, and only device keys belong to a host.
  if (heldKeys.includes(key) || !key.startsWith('device:')) return;
  const deviceId = key.slice('device:'.length);
  if (holdsDeviceOfSameHost(deviceId, heldKeys) && locks.has(key)) {
    throw deviceExecutionLockBusy(deviceId);
  }
}

function holdsDeviceOfSameHost(
  deviceId: string,
  heldKeys: readonly RequestExecutionLockKey[],
): boolean {
  const host = hostDeviceIdOf(deviceId);
  return heldKeys.some(
    (key) => key.startsWith('device:') && hostDeviceIdOf(key.slice('device:'.length)) === host,
  );
}

function deviceExecutionLockBusy(deviceId: string): AppError {
  return new AppError(
    'DEVICE_IN_USE',
    `Another request is using ${deviceId}, and this request already holds another device of the same host.`,
    {
      reason: REQUEST_EXECUTION_REASONS.deviceLockBusy.reason,
      deviceId,
      hint: 'Run this step as a separate request, or retry once the other request finishes.',
    },
  );
}

/**
 * Takes `keys` in order, then runs `task`. `beforeAcquire` runs synchronously just before each
 * key is taken, so a check it makes cannot go stale before the lock is queued.
 */
export async function withRequestExecutionLockKeys<T>(
  locks: Map<string, Promise<unknown>>,
  keys: readonly RequestExecutionLockKey[],
  task: () => Promise<T>,
  signal?: AbortSignal,
  beforeAcquire?: (key: RequestExecutionLockKey) => void,
): Promise<T> {
  const [key, ...remainingKeys] = keys;
  if (!key) return await task();
  beforeAcquire?.(key);
  return await withKeyedLock(
    locks,
    key,
    async () =>
      await withRequestExecutionLockKeys(locks, remainingKeys, task, signal, beforeAcquire),
    signal,
  );
}

export function createSessionExecutionLock(
  locks: Map<string, Promise<unknown>>,
): WithSessionExecutionLock {
  return async (address, task, signal) => {
    const attemptLocks = createRequestExecutionLocks({
      locks,
      initialKeys: [sessionExecutionLockKey(address)],
      scope: signal ? { signal } : undefined,
    });
    return await attemptLocks.run(() => task(attemptLocks.retainDevice));
  };
}
