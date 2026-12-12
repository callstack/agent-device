import type { DaemonConnection } from '@agent-device/contracts/client';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { LocalDaemonStopResult } from '../daemon-stop.ts';

export type StopDaemonOptions = {
  /** Also clean up retained runners of the stopped daemon, like `daemon stop --clean`. */
  clean?: boolean;
  /** The host the daemon was ensured with; defaults to this process's environment and directory. */
  host?: HostEnvironment;
  /**
   * Stops waiting. The stop keeps running in this process, and the call rejects with
   * `details.reason: 'request_canceled'` and `details.outcome: 'unconfirmed'`: nothing about the
   * daemon's exit or its provider releases is known.
   */
  signal?: AbortSignal;
};

export type DaemonStopReport = LocalDaemonStopResult;

/**
 * Stops the detached daemon `ensureDaemon` returned, like `agent-device daemon stop`. Only that daemon
 * lifetime is stopped: a successor on the same state directory is left alone, and the result reports
 * `not-running` with a warning.
 */
export async function stopDaemon(
  connection: DaemonConnection,
  options: StopDaemonOptions = {},
): Promise<DaemonStopReport> {
  const { signal } = options;
  const host = options.host ?? captureHostEnvironment(process);
  const unconfirmed = () =>
    createRequestCanceledError(
      { stateDir: connection.stateDir, daemon: connection.daemon, outcome: 'unconfirmed' },
      signal?.reason,
    );
  const { stopLocalDaemon } = await import('../daemon-stop.ts');
  // Checked after the last await: from here to the listener below nothing yields.
  if (signal?.aborted) throw unconfirmed();
  const stop = stopLocalDaemon({
    paths: resolveDaemonPaths(connection.stateDir, host),
    host,
    clean: options.clean === true,
    expected: connection.daemon,
  });
  if (!signal) return await stop;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(unconfirmed());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // The stop is left running, so its own failure after an abort is not reported anywhere.
  stop.catch(() => {});
  try {
    return await Promise.race([stop, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
