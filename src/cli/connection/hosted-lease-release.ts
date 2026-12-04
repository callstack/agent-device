import type { AgentDeviceClient } from '@agent-device/command-surface';
import { isInactiveLeaseError, parseLeaseDeviceKey } from '@agent-device/contracts/lease-scope';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import {
  buildRemoteConnectionRequestMetadata,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import {
  readCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
  type LeaseReleaseScope,
} from './cloud-connection-record.ts';
import { HOSTED_READINESS_REASONS } from './hosted-readiness.ts';

/**
 * The durable release scopes of a hosted generation (ADR 0040). A proxy-front lease is saved on the
 * generation record from the moment its id is proposed or granted until a release or an absence is
 * confirmed. `connect` cleanup, revalidation and `disconnect` drain it through one function.
 */

/** The scope a lease id is proposed or granted under, read from the connection state. */
export function leaseReleaseScope(
  leaseId: string,
  state: Pick<
    RemoteConnectionState,
    'tenant' | 'runId' | 'leaseBackend' | 'leaseProvider' | 'clientId' | 'deviceKey'
  >,
): LeaseReleaseScope {
  return {
    leaseId,
    tenant: state.tenant,
    runId: state.runId,
    ...(state.leaseBackend ? { leaseBackend: state.leaseBackend } : {}),
    ...(state.leaseProvider ? { leaseProvider: state.leaseProvider } : {}),
    ...(state.clientId ? { clientId: state.clientId } : {}),
    ...(state.deviceKey ? { deviceKey: state.deviceKey } : {}),
  };
}

/** The record with `scope` saved, replacing a saved scope of the same id or of `replaces`. */
export function withLeaseRelease(
  record: CloudConnectionRecord,
  scope: LeaseReleaseScope,
  replaces?: string,
): CloudConnectionRecord {
  const others = (record.leaseReleases ?? []).filter(
    ({ leaseId }) => leaseId !== scope.leaseId && leaseId !== replaces,
  );
  return { ...record, leaseReleases: [...others, scope] };
}

/** Saves the scope of a granted lease, with the device it names, before anything validates it. */
export function holdGrantedLease(
  location: ConnectionLocation,
  generation: string,
  state: RemoteConnectionState,
): void {
  const record = readCloudConnection(location);
  if (!state.leaseId || record?.generation !== generation) return;
  writeCloudConnection(location, withLeaseRelease(record, leaseReleaseScope(state.leaseId, state)));
}

/** One release request: `released` or `absent` confirms it, anything else leaves it outstanding. */
export type LeaseReleaser = (
  scope: LeaseReleaseScope,
) => Promise<{ released: boolean; absent?: boolean }>;

/**
 * The cap of one lease release, on the process timers: it never keeps the process alive, and it
 * ends a release that a stalled front would otherwise hold past the connect cleanup.
 */
export function leaseReleaseTimeout(timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('lease release timed out', 'TimeoutError')),
    timeoutMs,
  );
  timer.unref?.();
  return controller.signal;
}

type LeaseReleaseRoute = Pick<
  Parameters<AgentDeviceClient['leases']['release']>[0],
  'daemonBaseUrl' | 'daemonAuthToken' | 'daemonTransport'
>;

/** Releases by scope on a route: the proxy front itself, or the client's own daemon route. */
export function daemonLeaseReleaser(
  client: AgentDeviceClient,
  route: LeaseReleaseRoute,
  timeoutMs?: number,
): LeaseReleaser {
  return async (scope) => {
    try {
      return await client.leases.release({
        ...(timeoutMs ? { signal: leaseReleaseTimeout(timeoutMs) } : {}),
        tenant: scope.tenant,
        runId: scope.runId,
        leaseId: scope.leaseId,
        leaseBackend: scope.leaseBackend,
        ...route,
        ...buildRemoteConnectionRequestMetadata(scope),
      });
    } catch (error) {
      // An inactive lease is already gone, so the release has nothing left to do.
      if (isInactiveLeaseError(error)) return { released: false, absent: true };
      throw error;
    }
  };
}

/**
 * The scopes a generation still has to release. A record saved before scopes were tracked names
 * its lease only through the state, or through its proposed id while no grant was saved.
 */
function outstandingLeaseReleases(
  record: CloudConnectionRecord | null,
  state: RemoteConnectionState | null,
): LeaseReleaseScope[] {
  if (record?.leaseReleases) {
    // A lease that the daemon reported ended by `close` needs no second release.
    return record.leaseReleases
      .filter(({ leaseId }) => leaseId !== state?.endedLeaseId)
      .map((scope) =>
        scope.deviceKey === undefined && state?.leaseId === scope.leaseId && state.deviceKey
          ? { ...scope, deviceKey: state.deviceKey }
          : scope,
      );
  }
  const leaseId = state?.leaseId ?? record?.hostedLeaseId;
  return state && leaseId ? [leaseReleaseScope(leaseId, state)] : [];
}

function confirmLeaseRelease(location: ConnectionLocation, generation: string, leaseId: string) {
  const record = readCloudConnection(location);
  if (record?.generation !== generation) return;
  writeCloudConnection(location, {
    ...record,
    leaseReleases: (record.leaseReleases ?? []).filter((scope) => scope.leaseId !== leaseId),
  });
}

export type LeaseDrain = {
  confirmed: boolean;
  /** The lease ids still outstanding, with the last failure, when not confirmed. */
  outstanding: string[];
  error?: string;
};

/**
 * Releases every outstanding scope that `select` admits and clears each one only on a confirmed
 * release or absence. A refused token proves the end only once the hosted broker confirmed it
 * ended the booking: that end takes the lease's authority with it.
 */
export async function drainHostedLeases(options: {
  location: ConnectionLocation;
  state: RemoteConnectionState | null;
  release: LeaseReleaser;
  brokerEnded: () => Promise<boolean>;
  select?: (scope: LeaseReleaseScope) => boolean;
}): Promise<LeaseDrain> {
  const { location, state, release, brokerEnded } = options;
  const record = readCloudConnection(location);
  const scopes = outstandingLeaseReleases(record, state).filter(options.select ?? (() => true));
  const outstanding: string[] = [];
  let failure: string | undefined;
  for (const scope of scopes) {
    const outcome = await releaseScope(scope, release, brokerEnded);
    if (outcome.confirmed && record) {
      confirmLeaseRelease(location, record.generation, scope.leaseId);
    } else if (!outcome.confirmed) {
      outstanding.push(scope.leaseId);
      failure = outcome.error;
    }
  }
  return { confirmed: outstanding.length === 0, outstanding, error: failure };
}

/**
 * The lease names its device as `<platform>:<target>:<id>`. A device on another target is one that
 * no command of this connection can see, so connect stops before it commits. Its saved scope is
 * released here; a release that is not confirmed stays saved for a later cleanup.
 */
export async function rollbackOffTargetGrant(options: {
  location: ConnectionLocation;
  state: RemoteConnectionState;
  release: LeaseReleaser;
}): Promise<void> {
  const { state } = options;
  const granted = parseLeaseDeviceKey(state.deviceKey)?.target;
  const bound = state.target ?? 'mobile';
  if (granted === undefined || granted === bound || !state.leaseId) return;
  const leaseId = state.leaseId;
  const drain = await drainHostedLeases({
    ...options,
    brokerEnded: async () => false,
    select: (scope) => scope.leaseId === leaseId,
  }).catch((error: unknown) => ({
    confirmed: false,
    outstanding: [leaseId],
    error: errorMessage(error),
  }));
  throw new AppError(
    'COMMAND_FAILED',
    `The hosted lease granted a ${granted} device, but this connection is bound to ${bound}.`,
    {
      reason: HOSTED_READINESS_REASONS.targetMismatch.reason,
      stage: 'lease',
      target: bound,
      granted,
      ...(drain.confirmed
        ? {}
        : {
            leaseRollback: {
              leaseId,
              released: false,
              ...(drain.error ? { error: drain.error } : {}),
            },
          }),
    },
  );
}

async function releaseScope(
  scope: LeaseReleaseScope,
  release: LeaseReleaser,
  brokerEnded: () => Promise<boolean>,
): Promise<{ confirmed: boolean; error?: string }> {
  try {
    const outcome = await release(scope);
    return outcome.released || outcome.absent === true
      ? { confirmed: true }
      : { confirmed: false, error: 'the proxy front did not confirm the lease release' };
  } catch (error) {
    if (isAuthRefusal(error) && (await brokerEnded())) return { confirmed: true };
    return { confirmed: false, error: errorMessage(error) };
  }
}

function isAuthRefusal(error: unknown): boolean {
  return error instanceof AppError && error.code === 'UNAUTHORIZED';
}
