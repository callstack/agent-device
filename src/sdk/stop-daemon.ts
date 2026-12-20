import type { DaemonConnection } from '@agent-device/contracts/client';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  createIdentityReaderResolver,
  lifecycleHostOf,
  withScopedIdentityReader,
  type IdentityReaderResolver,
} from '@agent-device/daemon-client';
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
  const host = lifecycleHostOf(options.host);
  // The installed reader answers the stop's identity reads. Resolving it is a pre-dispatch wait: a
  // cancellation there yields the unconfirmed error and never dispatches the stop, so the resolver
  // cancels with that error. The scope wrapper binds the reader for the stop's reads and carries no
  // guard of its own — cancellation belongs to this call's unconfirmed contract, not a generic
  // startup guard — and the exact-lifetime check stays on the stop it dispatches.
  const identity = createIdentityReaderResolver(host);
  const reader: IdentityReaderResolver = {
    resolve: () => awaitWithSignal(identity.resolve(), signal, unconfirmed),
  };
  return await withScopedIdentityReader(reader, async () => {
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
  });
}
