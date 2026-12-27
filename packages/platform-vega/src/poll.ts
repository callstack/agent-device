import { createRequestCanceledError } from '@agent-device/kernel/errors';

/**
 * Timers for this family's device polls. The host kit's retry module is off limits to a bundled plugin
 * (it loads the host kit's exec and diagnostics internals), and these waits need nothing from the host.
 */

/** Resolves after `ms`, or as soon as `signal` aborts; the caller checks the signal afterwards. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Probes until `settled` accepts a value or `timeoutMs` passes, answering the last value either way. */
export async function pollUntilSettled<T>(params: {
  probe: () => Promise<T>;
  settled: (value: T) => boolean;
  timeoutMs: number;
  intervalMs: number;
  signal?: AbortSignal;
}): Promise<Readonly<{ settled: boolean; value: T }>> {
  const { probe, settled, timeoutMs, intervalMs, signal } = params;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw createRequestCanceledError();
    const value = await probe();
    if (signal?.aborted) throw createRequestCanceledError();
    if (settled(value)) return { settled: true, value };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { settled: false, value };
    await sleep(Math.min(intervalMs, remainingMs), signal);
  }
}
