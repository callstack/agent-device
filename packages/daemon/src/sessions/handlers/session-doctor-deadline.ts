import { getRequestDeadlineMs, getRequestSignal } from '@agent-device/host-kit/request';
import { openScope } from '@agent-device/host-kit/retry';
import type { SettleWithinOutcome } from '@agent-device/host-kit/settle-within';

export type DoctorDeadline = ReturnType<typeof createDoctorDeadline>;

/** All diagnostics share one cutoff. Expiry returns partial results. Caller cancellation rejects. */
export function createDoctorDeadline(requestId: string | undefined) {
  const atMs = getRequestDeadlineMs(requestId);
  const request = getRequestSignal(requestId);
  // Request deadlines are absolute. A clock rollback cannot give a spent budget back.
  let now = Date.now();
  const scope =
    atMs === undefined
      ? undefined
      : openScope(
          request,
          {
            maxMs: atMs - now,
            expired: () => new DOMException('Doctor result deadline reached', 'TimeoutError'),
          },
          () => now,
        );
  const signal = scope?.signal ?? request ?? new AbortController().signal;

  function checkpoint() {
    request?.throwIfAborted();
    now = Math.max(now, Date.now());
    scope?.commit(() => undefined);
  }

  async function within<T>(
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<SettleWithinOutcome<T>> {
    try {
      await Promise.resolve();
      checkpoint();
      const value = await readUntilStopped(signal, work).finally(checkpoint);
      return { kind: 'settled', value };
    } catch (error) {
      request?.throwIfAborted();
      if (signal.aborted) return { kind: 'deadline' };
      throw error;
    }
  }

  return Object.freeze({
    atMs,
    signal,
    within,
    remainingMs: () => {
      if (atMs === undefined) return undefined;
      return signal.aborted ? 0 : Math.max(0, atMs - Math.max(now, Date.now()));
    },
    spent: () => signal.aborted && !request?.aborted,
    throwIfCanceled: () => request?.throwIfAborted(),
    close: () => scope?.close(),
  });
}

// A diagnostic may ignore cancellation. Wake its waiter anyway, and observe any late rejection.
async function readUntilStopped<T>(
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const result = Promise.withResolvers<T>();
  const onAbort = () => result.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    work(signal).then(result.resolve, result.reject);
    return await result.promise;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
