import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  isInactiveLeaseError,
  LEASE_DEVICE_SPEC_KEYS,
  CONNECTION_SCOPE_REASONS,
  deviceSpecUnsupportedError,
  LEASE_REASONS,
  readLeaseAllocateProviderFlags,
  requireLeaseDeviceSpec,
} from '@agent-device/contracts/lease-scope';
import {
  buildRemoteConnectionRequestMetadata,
  mergeRemoteConnectionRequestMetadata,
  narrowConnectionPlatform,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { AppError, asAppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import { leaseBackendForPlatform, type LeaseBackend } from '@agent-device/kernel/contracts';
import type { Lease } from '@agent-device/contracts/client';
import type { CliFlags } from '@agent-device/contracts/command';
import type { CloudProviderSessionResult } from '@agent-device/contracts/observability';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { connectionProviderCapabilities } from '../connection/provider-policy.ts';
import {
  connectionLeasePolicyForState,
  type ConnectionLeasePolicy,
} from './connection-lease-policy.ts';
import { bindLeaseNamedDevice } from './proxy-lease-device.ts';
import {
  leaseCheckedByAdmission,
  leaseOfConnection,
  type AdmissionCheckedLease,
  type ReusedLeaseCheck,
} from './connection-lease-admission.ts';

type LeaseRelease = () => Promise<{ released: boolean }>;

const LEASE_ROLLBACK_RELEASE_FAILED_REASON = 'LEASE_RELEASE_FAILED';

const CONNECTION_LEASE_REASONS = {
  // The CLI already tracks an allocated lease and must release or transfer it before it allocates
  // another.
  ledgerOverwrite: { reason: 'LEASE_LEDGER_OVERWRITE' },
} as const satisfies ReasonTable<'leases'>;

type TrackedLease = {
  leaseId: string;
  release: LeaseRelease;
  rollbackOnFailure: boolean;
};

/** One allocated lease awaits discard or transfer to a durable session record. */
export type LeaseLedger = {
  /** Release or transfer the previous lease before tracking another allocation. */
  track(lease: TrackedLease): void;
  /** Undefined means untracked; a resolved release also ends ownership when no such lease exists. */
  end(leaseId: string, failure?: AppError): Promise<{ released: boolean } | undefined>;
  transfer(leaseId: string | undefined): void;
  releaseOwnedOnFailure(failure: unknown): Promise<unknown>;
};

export function createLeaseLedger(): LeaseLedger {
  let owned: TrackedLease | undefined;

  async function end(
    leaseId: string,
    failure?: AppError,
  ): Promise<{ released: boolean } | undefined> {
    if (owned?.leaseId !== leaseId) return undefined;
    try {
      const outcome = await owned.release();
      owned = undefined;
      if (failure && failure.details?.leaseRollback !== undefined) {
        delete failure.details.leaseRollback;
        failure.details.released = outcome.released;
      }
      return outcome;
    } catch (error) {
      const primary = failure ?? asAppError(error, 'COMMAND_FAILED');
      primary.details = {
        ...primary.details,
        leaseRollback: {
          leaseId,
          released: false,
          reason: LEASE_ROLLBACK_RELEASE_FAILED_REASON,
          error: errorMessage(error),
        },
      };
      throw primary;
    }
  }

  return {
    track(lease) {
      if (owned !== undefined) {
        throw new AppError(
          'COMMAND_FAILED',
          'Release or transfer the tracked lease before another allocation.',
          {
            reason: CONNECTION_LEASE_REASONS.ledgerOverwrite.reason,
            leaseId: owned.leaseId,
            trackedLeaseId: lease.leaseId,
          },
        );
      }
      owned = lease;
    },
    end,
    transfer(leaseId) {
      if (owned?.leaseId === leaseId) owned = undefined;
    },
    async releaseOwnedOnFailure(failure) {
      if (!owned?.rollbackOnFailure) return failure;
      try {
        await end(owned.leaseId, asAppError(failure, 'COMMAND_FAILED'));
        return failure;
      } catch (error) {
        return error;
      }
    },
  };
}

/** Allocation enters the ledger before validation; only confirmed creation permits later rollback. */
export async function acquireConnectionLease(options: {
  command: string;
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  nextFlags: CliFlags;
  positionals?: string[];
  leaseLedger: LeaseLedger;
  reusedLeaseCheck?: ReusedLeaseCheck;
  savedState?: RemoteConnectionState;
  /** Whether the command prepares a runtime under the lease; unknown counts as yes. */
  preparesRuntime?: (flags: CliFlags) => boolean;
}): Promise<{
  state: RemoteConnectionState;
  changed: boolean;
  /** Set when the command's admission, not a heartbeat, checks this reused lease. */
  admissionCheckedLease?: AdmissionCheckedLease;
}> {
  const { command, client, state, nextFlags, leaseLedger } = options;
  const deferredAppSelection = connectionProviderCapabilities(
    state.leaseProvider,
  ).supportsDeferredAppSelection;
  const initialApp =
    deferredAppSelection && command === PUBLIC_COMMANDS.open ? options.positionals?.[0] : undefined;
  if (deferredAppSelection) delete nextFlags.providerApp;
  const leasePolicy = connectionLeasePolicyForState(state);
  let nextState = state;
  let changed = false;
  let admissionCheckedLease: AdmissionCheckedLease | undefined;
  if (leasePolicy.shouldAllocate(command)) {
    const materialized = await materializeLeaseForCommand({
      command,
      positionals: options.positionals,
      client,
      state,
      nextState,
      nextFlags,
      initialApp,
      policy: leasePolicy,
      leaseLedger,
      reusedLeaseCheck: options.reusedLeaseCheck,
      savedState: options.savedState,
      preparesRuntime: options.preparesRuntime,
    });
    nextState = materialized.state;
    changed = materialized.changed;
    admissionCheckedLease = materialized.admissionCheckedLease;
  }
  nextState = {
    ...nextState,
    platform: carriedConnectionPlatform(state.session, nextState, nextFlags),
  };
  nextFlags.platform = nextState.platform;
  return { state: nextState, changed, admissionCheckedLease };
}

/**
 * Settles the platform axis: a command that reached no allocator still returns flags and a record on
 * this axis, and the record can carry an alias the request asked to narrow. Same rule as the binding
 * path inside the allocator, so a connection whose backend rents one leaf cannot serve another leaf
 * simply because this command never allocated.
 */
function carriedConnectionPlatform(
  session: string,
  state: RemoteConnectionState,
  flags: CliFlags,
): CliFlags['platform'] {
  const platform = narrowConnectionPlatform({
    leaseBackend: state.leaseBackend,
    recordedPlatform: state.platform,
    requestedPlatform: flags.platform,
  });
  if (!platform.ok) {
    throw connectionPlatformConflict({
      session,
      leaseBackend: state.leaseBackend,
      boundPlatform: platform.boundPlatform,
      requestedPlatform: platform.requestedPlatform,
      detail: 'bound-connection',
    });
  }
  return platform.platform;
}

async function materializeLeaseForCommand(options: {
  command: string;
  positionals?: string[];
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  nextState: RemoteConnectionState;
  nextFlags: CliFlags;
  initialApp?: string;
  policy: ConnectionLeasePolicy;
  leaseLedger: LeaseLedger;
  reusedLeaseCheck?: ReusedLeaseCheck;
  savedState?: RemoteConnectionState;
  preparesRuntime?: (flags: CliFlags) => boolean;
}): Promise<{
  state: RemoteConnectionState;
  changed: boolean;
  admissionCheckedLease?: AdmissionCheckedLease;
}> {
  const { command, client, state, nextFlags, policy, leaseLedger } = options;
  const preliminaryLeaseBackend = state.leaseBackend ?? resolveRequestedLeaseBackend(nextFlags);
  let nextState = options.nextState;
  const resolvedLeaseState = await policy.resolveLeaseState({
    command,
    client,
    state: nextState,
    flags: nextFlags,
    leaseBackend: preliminaryLeaseBackend,
  });
  if (!resolvedLeaseState.allocateBySpec && nextFlags.deviceNeeds?.length) {
    throw deviceSpecUnsupportedError(
      ['deviceNeeds'],
      '--device-needs requires a CLI proxy connection that allocates by device spec.',
      { session: state.session },
    );
  }
  nextState = resolvedLeaseState.state;
  const leaseBackend =
    nextState.leaseBackend ??
    preliminaryLeaseBackend ??
    requireRequestedLeaseBackend(nextFlags, command);
  assertRequestedConnectionBackend(state, leaseBackend);
  const platform = carriedConnectionPlatform(
    state.session,
    { ...nextState, leaseBackend },
    nextFlags,
  );
  assertRequestedConnectionTarget(state, nextFlags);
  nextState = { ...nextState, platform };
  nextFlags.platform = platform;
  const admissionCheckedLease = leaseCheckedByAdmission({
    command,
    positionals: options.positionals,
    state: nextState,
    flags: nextFlags,
    leaseBackend,
    policy,
    allocateBySpec: resolvedLeaseState.allocateBySpec,
    savedState: options.savedState,
    preparesRuntime: options.preparesRuntime?.(nextFlags) ?? true,
    check: options.reusedLeaseCheck,
  });
  let materializedLease = admissionCheckedLease
    ? {
        lease: leaseOfConnection(nextState, admissionCheckedLease.leaseId, leaseBackend),
        allocated: false,
      }
    : await allocateOrReuseLease(
        client,
        nextState,
        leaseBackend,
        policy,
        nextFlags,
        options.initialApp,
        resolvedLeaseState.allocateBySpec,
        leaseLedger,
        options.reusedLeaseCheck?.inactiveLeaseId,
      );
  if (resolvedLeaseState.allocateBySpec) {
    const bound = await bindLeaseNamedDevice({
      client,
      state: nextState,
      flags: nextFlags,
      leaseBackend,
      materialized: materializedLease,
      leaseLedger,
      allocateByDeviceKey: (boundState, flags) =>
        allocateOrReuseLease(
          client,
          boundState,
          leaseBackend,
          policy,
          flags,
          options.initialApp,
          undefined,
          leaseLedger,
        ),
    });
    nextState = bound.state;
    materializedLease = bound.materialized;
  }
  const lease = materializedLease.lease;
  nextFlags.leaseId = lease.leaseId;
  nextFlags.leaseBackend = leaseBackend;
  nextFlags.target = nextState.target ?? nextFlags.target;
  if (leaseStateMatches(nextState, lease, leaseBackend)) {
    return { state: nextState, changed: false, admissionCheckedLease };
  }
  return {
    state: buildMaterializedLeaseState(nextState, lease, leaseBackend, nextFlags),
    changed: true,
  };
}

function leaseStateMatches(
  state: RemoteConnectionState,
  lease: Lease,
  leaseBackend: LeaseBackend,
): boolean {
  return (
    state.leaseId === lease.leaseId &&
    state.leaseBackend === leaseBackend &&
    state.deviceKey === (lease.deviceKey ?? state.deviceKey)
  );
}

function buildMaterializedLeaseState(
  state: RemoteConnectionState,
  lease: Lease,
  leaseBackend: LeaseBackend,
  flags: CliFlags,
): RemoteConnectionState {
  const connection = mergeRemoteConnectionRequestMetadata(lease, state);
  return {
    ...state,
    leaseId: lease.leaseId,
    leaseBackend,
    ...connection,
    platform: state.platform ?? flags.platform,
    target: state.target ?? flags.target,
    updatedAt: new Date().toISOString(),
  };
}

/** The host allocated a `macos-app` lease and ends it itself; a tenant never releases it. */
export function isHostAllocatedLease(state: RemoteConnectionState): boolean {
  return state.leaseBackend === 'macos-app';
}

export async function releaseRemoteConnectionLease(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  // The daemon bearer token is never persisted on `state` (ADR 0007); callers
  // pass the token already resolved via the flag/env/CLI-session chain.
  daemonAuthToken?: string,
): Promise<{ released: boolean; provider?: CloudProviderSessionResult }> {
  if (!state.leaseId || isHostAllocatedLease(state)) return { released: false };
  const result = await client.leases.release({
    tenant: state.tenant,
    runId: state.runId,
    leaseId: state.leaseId,
    leaseBackend: state.leaseBackend,
    daemonBaseUrl: state.daemon?.baseUrl,
    daemonAuthToken,
    daemonTransport: state.daemon?.transport,
    daemonServerMode: state.daemon?.serverMode,
    ...buildRemoteConnectionRequestMetadata(state),
  });
  return result;
}

/**
 * The release that ends a lease this command allocated, scoped exactly as the allocation was: the
 * ledger holds it from the moment the provider grants the lease, so any later cleanup — this
 * command's failure path or a binding that refuses the lease — ends the same lease the same way.
 */
function leaseAllocationRelease(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  leaseBackend: LeaseBackend,
  lease: Lease,
): LeaseRelease {
  return async () =>
    await client.leases.release({
      tenant: state.tenant,
      runId: state.runId,
      leaseId: lease.leaseId,
      leaseBackend,
      ...mergeRemoteConnectionRequestMetadata(lease, state),
      ...(lease.deviceKey !== undefined ? { deviceKey: lease.deviceKey } : {}),
    });
}

export function resolveRequestedLeaseBackend(flags: CliFlags): LeaseBackend | undefined {
  return flags.leaseBackend ?? leaseBackendForPlatform(flags.platform);
}

function requireRequestedLeaseBackend(flags: CliFlags, command: string): LeaseBackend {
  const leaseBackend = resolveRequestedLeaseBackend(flags);
  if (leaseBackend) return leaseBackend;
  throw new AppError(
    'INVALID_ARGS',
    `${command} requires --platform ios|android|harmonyos or --lease-backend when the remote connection has not resolved a lease yet.`,
  );
}

/** Legacy allocations enter the ledger for the device-key fallback but cannot be rolled back. */
async function allocateOrReuseLease(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  leaseBackend: LeaseBackend,
  policy: ConnectionLeasePolicy,
  flags: CliFlags,
  initialApp: string | undefined,
  allocateBySpec: boolean | undefined,
  leaseLedger: LeaseLedger,
  inactiveLeaseId?: string,
): Promise<{ lease: Lease; allocated: boolean }> {
  const connection = buildRemoteConnectionRequestMetadata(state);
  if (state.leaseId && state.leaseBackend === leaseBackend && state.leaseId !== inactiveLeaseId) {
    const existing = await heartbeatOrAllocateLease(client, state.leaseId, {
      tenant: state.tenant,
      runId: state.runId,
      leaseBackend,
      ...connection,
      ttlMs: policy.ttlMs(state),
    });
    if (existing) return { lease: existing, allocated: false };
  }
  if (leaseBackend === 'macos-app') {
    throw new AppError('UNAUTHORIZED', 'The host-allocated macos-app lease is no longer active.', {
      reason: LEASE_REASONS.notFound.reason,
      leaseId: state.leaseId,
      hint: 'Ask the host for a new macos-app lease and update the remote config.',
    });
  }
  // The spec rides only a by-spec allocate, so it is added below rather than taken from the flags.
  const providerFlags = readLeaseAllocateProviderFlags(flags);
  for (const key of LEASE_DEVICE_SPEC_KEYS) delete providerFlags[key];
  const lease = await client.leases.allocate({
    tenant: state.tenant,
    runId: state.runId,
    leaseId: policy.newLeaseId?.(),
    leaseBackend,
    ...connection,
    ...(allocateBySpec ? { deviceKey: undefined } : {}),
    ttlMs: policy.ttlMs(state),
    ...providerFlags,
    platform: state.platform ?? flags.platform,
    target: state.target ?? flags.target,
    ...(allocateBySpec ? requireLeaseDeviceSpec(flags).spec : {}),
    providerApp: initialApp ?? flags.providerApp,
  });
  if (lease.created !== false) {
    leaseLedger.track({
      leaseId: lease.leaseId,
      release: leaseAllocationRelease(client, state, leaseBackend, lease),
      rollbackOnFailure: lease.created === true,
    });
  }
  return { lease, allocated: true };
}

/**
 * The refusal raised when the platform axis cannot be decided: two of the backend, the record, and
 * the request name devices that are not the same device. `detail` says which of the three disagreed,
 * because the advice differs — a bound connection is replaced with `--force`, and a request that
 * contradicts itself has no `--force` to reach.
 */
export function connectionPlatformConflict(
  options: Readonly<{
    session: string;
    leaseBackend: LeaseBackend | undefined;
    boundPlatform?: CliFlags['platform'];
    requestedPlatform?: CliFlags['platform'];
    detail: 'bound-connection' | 'requested-backend';
  }>,
): AppError {
  return new AppError(
    'INVALID_ARGS',
    options.detail === 'bound-connection'
      ? 'Active remote connection is already bound to a different platform. Re-run connect --force to replace it.'
      : 'The requested platform does not match the device this lease backend rents.',
    {
      session: options.session,
      leaseBackend: options.leaseBackend,
      platform: options.boundPlatform,
      requestedPlatform: options.requestedPlatform,
      reason: CONNECTION_SCOPE_REASONS.platform.reason,
    },
  );
}

function assertRequestedConnectionBackend(
  state: RemoteConnectionState,
  requestedLeaseBackend: LeaseBackend,
): void {
  if (state.leaseBackend && state.leaseBackend !== requestedLeaseBackend) {
    throw new AppError(
      'INVALID_ARGS',
      'Active remote connection is already bound to a different lease backend. Re-run connect --force to replace it.',
      { session: state.session, leaseBackend: state.leaseBackend },
    );
  }
}

function assertRequestedConnectionTarget(state: RemoteConnectionState, flags: CliFlags): void {
  if (state.target && flags.target && state.target !== flags.target) {
    throw new AppError(
      'INVALID_ARGS',
      'Active remote connection is already bound to a different target. Re-run connect --force to replace it.',
      { session: state.session, target: state.target },
    );
  }
}

async function heartbeatOrAllocateLease(
  client: AgentDeviceClient,
  leaseId: string,
  scope: {
    tenant: string;
    runId: string;
    leaseBackend: LeaseBackend;
    leaseProvider?: RemoteConnectionState['leaseProvider'];
    clientId?: string;
    deviceKey?: string;
    ttlMs?: number;
  },
): Promise<Lease | undefined> {
  try {
    return await client.leases.heartbeat({
      ...scope,
      leaseId,
    });
  } catch (error) {
    if (isInactiveLeaseError(error)) return undefined;
    throw error;
  }
}
