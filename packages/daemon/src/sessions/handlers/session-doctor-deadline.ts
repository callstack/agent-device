import { getRequestDeadlineMs, getRequestSignal } from '@agent-device/host-kit/request';
import { settleWithin, type SettleWithinOutcome } from '@agent-device/host-kit/settle-within';

/**
 * The one absolute deadline for a doctor result: the request's result deadline, which the transport
 * registers as the client envelope less the result margin. Every diagnostic doctor awaits runs
 * through `within`, so a step that starts near the deadline cannot delay the answer.
 */
export type DoctorDeadline = Readonly<{
  /** When the result is due, or undefined for a request with no envelope. */
  atMs: number | undefined;
  /** True once a wait reached the deadline. Doctor then answers with the checks it has. */
  spent(): boolean;
  /** Throws the caller's cancellation reason, which outranks every timeout and failure. */
  throwIfCanceled(): void;
  /**
   * Runs `work` until the deadline. It rejects with the caller's cancellation reason as soon as the
   * request is canceled, whatever the deadline timer does. When the deadline wins, the signal given
   * to `work` aborts, so a read that honors it stops its host process.
   */
  within<T>(work: (signal: AbortSignal) => Promise<T>): Promise<SettleWithinOutcome<T>>;
}>;

export function createDoctorDeadline(requestId: string | undefined): DoctorDeadline {
  const atMs = getRequestDeadlineMs(requestId);
  const request = getRequestSignal(requestId);
  const stop = new AbortController();
  const signal = request ? AbortSignal.any([request, stop.signal]) : stop.signal;
  const run = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    if (atMs === undefined) return { kind: 'settled', value: await work(signal) } as const;
    const outcome = await settleWithin(async () => await work(signal), atMs - Date.now());
    if (outcome.kind === 'deadline') stop.abort();
    return outcome;
  };
  return Object.freeze({
    atMs,
    spent: () => stop.signal.aborted,
    throwIfCanceled: () => request?.throwIfAborted(),
    within: <T>(work: (signal: AbortSignal) => Promise<T>) =>
      new Promise<SettleWithinOutcome<T>>((resolve, reject) => {
        if (request?.aborted) {
          reject(request.reason);
          return;
        }
        if (stop.signal.aborted) {
          resolve({ kind: 'deadline' });
          return;
        }
        const onCancel = () => reject(request?.reason);
        request?.addEventListener('abort', onCancel, { once: true });
        void run(work)
          .then(resolve, reject)
          .finally(() => request?.removeEventListener('abort', onCancel));
      }),
  });
}
