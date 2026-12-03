import { AppError } from '@agent-device/kernel/errors';

import type { CdpSession, CdpTarget } from './cdp.ts';
import type { RemoteKeys } from './keys.ts';
import type { PageLog } from './page-log.ts';

export type PageTunnel = Readonly<{
  target: CdpTarget;
  /** Runs when the tunnel ends, including when the TV sleeps or the network drops. */
  onClose(listener: () => void): void;
  /** Resolves when vendor cleanup is confirmed. Calls after a failure retry cleanup. */
  close(): Promise<void>;
}>;

export type InstalledApp = Readonly<{ id: string; name: string }>;

type Cancellable = Readonly<{ signal?: AbortSignal }>;

/** One TV as its vendor tooling reaches it. */
export type TvConnection = Readonly<{
  /** The one identity of the physical TV, the same for every alias that reaches it. */
  id: string;
  /** The name the lease asked for, which the daemon selects the device by. */
  name: string;
  /** Starts the app and opens a tunnel to its page target. */
  launch(
    appId: string,
    options: Cancellable & {
      relaunch: boolean;
      retainFailedRemoval(remove: () => Promise<void>, error: unknown): void;
    },
  ): Promise<PageTunnel>;
  close(appId: string, options?: Cancellable): Promise<void>;
  listApps(options?: Cancellable): Promise<InstalledApp[]>;
}>;

export type TvPlatform = Readonly<{
  provider: string;
  /** Vendor name in messages, e.g. `webOS`. */
  label: string;
  remoteKeys: RemoteKeys;
  /** Resolves the TV a lease asks for; throws DEVICE_NOT_FOUND when there is none. */
  connectTv(requested: string | undefined): Promise<TvConnection>;
}>;

export type TunnelRemoval = () => Promise<void>;
export type TunnelRemovalResult = { error: unknown } | undefined;

export type TvSession = {
  readonly tv: TvConnection;
  readonly label: string;
  readonly logs: Map<string, PageLog>;
  readonly operations: Set<Promise<unknown>>;
  readonly retirementAbort: AbortController;
  appId?: string;
  /** Settles after all queued open and close operations, regardless of their outcomes. */
  lifecycle?: Promise<void>;
  /** Concurrent releases share the current cleanup attempt. */
  releaseAttempt?: Promise<void>;
  tunnel?: PageTunnel;
  readonly removals: Map<
    TunnelRemoval,
    { pending: Promise<TunnelRemovalResult> } | { error: unknown }
  >;
  page?: CdpSession;
};

export function tvLeaseEnded(session: TvSession): AppError {
  return new AppError('COMMAND_FAILED', `The ${session.label} TV lease ended`);
}

export async function runTvOperation<T>(
  session: TvSession,
  operation: () => Promise<T>,
): Promise<T> {
  if (session.retirementAbort.signal.aborted) throw tvLeaseEnded(session);
  const pending = operation();
  session.operations.add(pending);
  try {
    return await pending;
  } finally {
    session.operations.delete(pending);
  }
}
