import type { DaemonConnection } from '@agent-device/contracts/client';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { LocalDaemonStopResult } from '../client/daemon-stop.ts';

export type StopDaemonOptions = {
  /** Also clean up retained runners of the stopped daemon, like `daemon stop --clean`. */
  clean?: boolean;
  /** The host the daemon was ensured with; defaults to this process's environment and directory. */
  host?: HostEnvironment;
  /**
   * Stops waiting. The call rejects with `details.reason: 'request_canceled'` and
   * `details.outcome: 'unconfirmed'`. An abort before the stop is dispatched stops nothing. A stop
   * already dispatched keeps running in this process, and nothing about the daemon's exit or its
   * provider releases is known.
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
  // A dependent signal is aborted by the caller's signal itself, so no other listener on the
  // caller's signal can keep this call from observing the abort.
  const signal = options.signal ? AbortSignal.any([options.signal]) : undefined;
  const unconfirmed = () =>
    createRequestCanceledError(
      { stateDir: connection.stateDir, daemon: connection.daemon, outcome: 'unconfirmed' },
      signal?.reason,
    );
  const host = options.host ?? captureHostEnvironment(process);
  const { stopLocalDaemon } = await awaitWithSignal(
    import('../client/daemon-stop.ts'),
    signal,
    unconfirmed,
  );
  if (signal?.aborted) throw unconfirmed();
  return await awaitWithSignal(
    stopLocalDaemon({
      paths: resolveDaemonPaths(connection.stateDir, host),
      host,
      clean: options.clean === true,
      expected: connection.daemon,
    }),
    signal,
    unconfirmed,
  );
}
