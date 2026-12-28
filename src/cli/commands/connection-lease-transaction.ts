import type { CloudProviderSessionResult } from '@agent-device/contracts/observability';
import { selectPlannedRuntimeUses } from '@agent-device/command-registry/planned-operations';
import {
  describeRefusedOperation,
  resolveOpenApplicationRuntimeUse,
} from '@agent-device/contracts/application-lifecycle-runtime-plan';
import {
  resolveDeviceReadinessRuntimePlan,
  resolveGestureRuntimePlan,
  resolveScreenshotRuntimePlan,
  resolveSettingsRuntimePlan,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  hasRuntimeTransportHintValues,
  OPEN_LAUNCH_ARGUMENTS_SUBJECT,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { runtimeSubjectFact } from '@agent-device/contracts/platform-runtime';
import { isRuntimeOperationName } from '@agent-device/contracts/runtime-operation-names';
import { primedPluginConnection } from '@agent-device/plugins/connection';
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
import type { CliFlags, DaemonBatchStep } from '@agent-device/contracts/command';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import {
  connectionProviderCapabilities,
  providerRouteForConnection,
} from '../connection/provider-policy.ts';
import {
  connectionLeasePolicyForState,
  type ConnectionLeasePolicy,
  type HostedConnectionLease,
} from './connection-lease-policy.ts';
import { bindLeaseNamedDevice } from './proxy-lease-device.ts';
import {
  leaseCheckedByAdmission,
  leaseOfConnection,
  type AdmissionCheckedLease,
  type ReusedLeaseCheck,
} from './connection-lease-admission.ts';
import {
  recognizedReleaseFailure,
  refuseOffTargetGrant,
  withHostedLeaseReleaseCap,
} from './hosted-lease-target.ts';

type ProfileRequest = DaemonBatchStep & {
  firstBatchStep?: () => Promise<DaemonBatchStep | undefined>;
};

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
  /** A hosted front can echo the attachment credential in its text: a failure keeps its codes only. */
  hosted: boolean;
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
    const tracked = owned;
    if (tracked?.leaseId !== leaseId) return undefined;
    try {
      const outcome = await tracked.release();
      owned = undefined;
      if (failure && failure.details?.leaseRollback !== undefined) {
        delete failure.details.leaseRollback;
        failure.details.released = outcome.released;
      }
      return outcome;
    } catch (error) {
      const primary =
        failure ??
        (tracked.hosted
          ? new AppError(
              recognizedReleaseFailure(error).code ?? 'COMMAND_FAILED',
              'Could not confirm the release of the hosted lease.',
            )
          : asAppError(error, 'COMMAND_FAILED'));
      primary.details = {
        ...primary.details,
        leaseRollback: {
          leaseId,
          released: false,
          reason: LEASE_ROLLBACK_RELEASE_FAILED_REASON,
          ...(tracked.hosted ? hostedReleaseCodes(error) : { error: errorMessage(error) }),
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

function hostedReleaseCodes(error: unknown): { releaseCode?: string; releaseReason?: string } {
  const { code, reason } = recognizedReleaseFailure(error);
  return { ...(code ? { releaseCode: code } : {}), ...(reason ? { releaseReason: reason } : {}) };
}

/** Allocation enters the ledger before validation; only confirmed creation permits later rollback. */
export async function acquireConnectionLease(options: {
  command: string;
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  nextFlags: CliFlags;
  positionals?: string[];
  firstBatchStep?: ProfileRequest['firstBatchStep'];
  leaseLedger: LeaseLedger;
  env: NodeJS.ProcessEnv;
  hostedLease?: HostedConnectionLease;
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
  const { command, state, nextFlags, leaseLedger, hostedLease } = options;
  const client = withHostedLeaseReleaseCap(options.client, state);
  const deferredAppSelection = connectionProviderCapabilities(
    state.leaseProvider,
    options.env,
  ).supportsDeferredAppSelection;
  const initialApp =
    deferredAppSelection && command === PUBLIC_COMMANDS.open ? options.positionals?.[0] : undefined;
  if (deferredAppSelection) delete nextFlags.providerApp;
  const policy = connectionLeasePolicyForState(state, options.env);
  const leasePolicy = hostedLease
    ? { ...policy, newLeaseId: () => hostedLease.id, replaceSettled: hostedLease.replaceSettled }
    : policy;
  let nextState = state;
  let changed = false;
  let admissionCheckedLease: AdmissionCheckedLease | undefined;
  if (leasePolicy.shouldAllocate(command, state)) {
    const materialized = await materializeLeaseForCommand({
      command,
      positionals: options.positionals,
      firstBatchStep: options.firstBatchStep,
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
      env: options.env,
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
  firstBatchStep?: ProfileRequest['firstBatchStep'];
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  nextState: RemoteConnectionState;
  nextFlags: CliFlags;
  initialApp?: string;
  policy: ConnectionLeasePolicy;
  leaseLedger: LeaseLedger;
  env: NodeJS.ProcessEnv;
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
    env: options.env,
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
        options,
        client,
        nextState,
        leaseBackend,
        policy,
        nextFlags,
        options.initialApp,
        resolvedLeaseState.allocateBySpec,
        leaseLedger,
        options.env,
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
          options,
          client,
          boundState,
          leaseBackend,
          policy,
          flags,
          options.initialApp,
          undefined,
          leaseLedger,
          options.env,
        ),
    });
    nextState = bound.state;
    materializedLease = bound.materialized;
  }
  const lease = materializedLease.lease;
  // Connect, revalidation and every command check the device of the final reply itself, before it
  // merges with the saved metadata that could stand in for a key the reply left out.
  await refuseOffTargetGrant({
    state: nextState,
    deviceKey: admissionCheckedLease ? nextState.deviceKey : lease.deviceKey,
    granted: () => buildMaterializedLeaseState(nextState, lease, leaseBackend, nextFlags),
    leaseId: lease.leaseId,
    leaseLedger,
  });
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
): ReturnType<AgentDeviceClient['leases']['release']> {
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

/** A lease end is confirmed by its release or its absence. The host ends its own leases. */
export async function endProviderLease(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  daemonAuthToken: string | undefined,
): Promise<{
  released: boolean;
  confirmed: boolean;
  error?: string;
  provider?: CloudProviderSessionResult;
}> {
  if (!state.leaseId || isHostAllocatedLease(state)) return { released: false, confirmed: true };
  try {
    const release = await releaseRemoteConnectionLease(client, state, daemonAuthToken);
    const { released, absent, provider } = release;
    return { released, confirmed: released || absent === true, provider };
  } catch (error) {
    if (isInactiveLeaseError(error)) return { released: false, confirmed: true };
    return { released: false, confirmed: false, error: errorMessage(error) };
  }
}

/**
 * Releases the lease of a proxy-front attachment through the hosted daemon that issued it. The
 * attachment token authorizes the release, so the connection's own daemon settings are not used.
 */
export async function releaseProxyFrontConnectionLease(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  attachment: { daemonBaseUrl: string; daemonAuthToken: string },
  timeoutMs?: number,
): ReturnType<AgentDeviceClient['leases']['release']> {
  if (!state.leaseId || isHostAllocatedLease(state)) return { released: false };
  try {
    return await client.leases.release({
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      tenant: state.tenant,
      runId: state.runId,
      leaseId: state.leaseId,
      leaseBackend: state.leaseBackend,
      daemonBaseUrl: attachment.daemonBaseUrl,
      daemonAuthToken: attachment.daemonAuthToken,
      daemonTransport: 'http',
      ...buildRemoteConnectionRequestMetadata(state),
    });
  } catch (error) {
    // An inactive lease is already gone, so the release has nothing left to do.
    if (isInactiveLeaseError(error)) return { released: false, absent: true };
    throw error;
  }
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
  request: ProfileRequest,
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  leaseBackend: LeaseBackend,
  policy: ConnectionLeasePolicy,
  flags: CliFlags,
  initialApp: string | undefined,
  allocateBySpec: boolean | undefined,
  leaseLedger: LeaseLedger,
  env: NodeJS.ProcessEnv,
  inactiveLeaseId?: string,
): Promise<{ lease: Lease; allocated: boolean }> {
  const connection = buildRemoteConnectionRequestMetadata(state);
  if (state.leaseId && state.leaseBackend === leaseBackend && state.leaseId !== inactiveLeaseId) {
    const existing = await heartbeatOrAllocateLease(client, state.leaseId, {
      tenant: state.tenant,
      runId: state.runId,
      leaseBackend,
      ...connection,
      ttlMs: policy.ttlMs(state, env),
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
  await requireProfileSupport(request, state, flags, env);
  // The spec rides only a by-spec allocate, so it is added below rather than taken from the flags.
  const providerFlags = readLeaseAllocateProviderFlags(flags);
  for (const key of LEASE_DEVICE_SPEC_KEYS) delete providerFlags[key];
  const allocation = {
    tenant: state.tenant,
    runId: state.runId,
    leaseId: policy.newLeaseId?.(),
    leaseBackend,
    ...connection,
    ...(allocateBySpec ? { deviceKey: undefined } : {}),
    ttlMs: policy.ttlMs(state, env),
    ...providerFlags,
    platform: state.platform ?? flags.platform,
    target: state.target ?? flags.target,
    ...(allocateBySpec ? requireLeaseDeviceSpec(flags).spec : {}),
    providerApp: initialApp ?? flags.providerApp,
  };
  const lease = await allocateConnectionLease(client, allocation, policy.replaceSettled);
  if (lease.created !== false) {
    leaseLedger.track({
      leaseId: lease.leaseId,
      release: leaseAllocationRelease(client, state, leaseBackend, lease),
      rollbackOnFailure: lease.created === true,
      hosted: state.cloudSession !== undefined,
    });
  }
  return { lease, allocated: true };
}

async function profilePlan(step: DaemonBatchStep, flags: Partial<CliFlags>) {
  const { command, positionals = [] } = step;
  const liveDiff =
    command === PUBLIC_COMMANDS.diff && positionals[0] === 'screenshot' && positionals.length === 1;
  if (command === PUBLIC_COMMANDS.screenshot || liveDiff) {
    const { screenshotOptionsFromFlags } = await import('@agent-device/contracts/capture');
    const screenshot = screenshotOptionsFromFlags(flags);
    const { use } = resolveScreenshotRuntimePlan({
      overlayRefs: screenshot.overlayRefs === true,
      cropOn: screenshot.cropOn !== undefined,
    });
    return { uses: [use], input: { kind: 'screenshot', value: screenshot } as const };
  }
  switch (command) {
    case PUBLIC_COMMANDS.boot: {
      const { use } = resolveDeviceReadinessRuntimePlan({ headless: flags.headless === true });
      return { uses: [use] };
    }
    case PUBLIC_COMMANDS.settings: {
      const plan = resolveSettingsRuntimePlan(positionals);
      if (plan.kind === 'read') return { uses: [plan.use], subject: plan.setting };
      const { parseSettingsMutation } = await import('@agent-device/contracts/settings');
      const input = { kind: 'settings', value: parseSettingsMutation(positionals) } as const;
      return { uses: [plan.use], subject: input.value.setting, input };
    }
    case PUBLIC_COMMANDS.gesture: {
      const gestures = await import('@agent-device/gestures/gesture-normalization');
      const { readGesturePayload } = await import('@agent-device/gestures/gesture-payload-reader');
      const payload = step.input
        ? readGesturePayload(step.input)
        : gestures.gesturePayloadFromPositionals(positionals, flags);
      const value = gestures.normalizeGestureCommandInput(payload);
      const input = { kind: 'gesture', value } as const;
      return { uses: [resolveGestureRuntimePlan(value).use], input };
    }
    case PUBLIC_COMMANDS.open: {
      const use = resolveOpenApplicationRuntimeUse({
        applyRuntimeHints: hasRuntimeTransportHintValues(step.runtime ?? flags),
        clearRemovedRuntimeHints: false,
      });
      const subject = flags.launchArgs?.length ? OPEN_LAUNCH_ARGUMENTS_SUBJECT : undefined;
      return { uses: [use], subject };
    }
    default:
      return { uses: selectPlannedRuntimeUses({ command, positionals, input: step.input, flags }) };
  }
}

async function requireProfileSupport(
  request: ProfileRequest,
  state: RemoteConnectionState,
  flags: CliFlags,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!state.leaseProvider || !state.platform) return;
  const daemonBaseUrl = state.daemon?.baseUrl ?? flags.daemonBaseUrl;
  if (providerRouteForConnection({ daemonBaseUrl, env }) !== 'drives-connection') return;
  const connection = primedPluginConnection(state.leaseProvider, env);
  if (!connection?.profileFacts) return;
  const step = (await request.firstBatchStep?.()) ?? request;
  const { uses, subject, input } = await profilePlan(step, step.flags ?? flags);
  if (!uses?.length) return;
  const facts = await connection.profileFacts(state.platform, input);
  // Only refuse when every possible use is blocked. Missing facts defer to device admission.
  const refusals = uses.map(({ required }) => {
    for (const operation of required) {
      if (!isRuntimeOperationName(operation)) continue;
      const fact = facts[operation];
      if (!fact) continue;
      const selected = subject ? runtimeSubjectFact(fact, subject) : fact;
      if (!selected.available) return { ...selected, operation };
    }
    return undefined;
  });
  const refusal = refusals[0];
  if (refusal && refusals.every(Boolean)) {
    const { operation, reason } = refusal;
    const { command, hint } = describeRefusedOperation(step.command, operation, refusal.hint);
    throw new AppError('UNSUPPORTED_OPERATION', `${command} is not supported on this device`, {
      reason,
      hint,
      dispatched: 'no',
    });
  }
}

async function allocateConnectionLease(
  client: AgentDeviceClient,
  input: Parameters<AgentDeviceClient['leases']['allocate']>[0],
  replaceSettled?: HostedConnectionLease['replaceSettled'],
): Promise<Lease> {
  try {
    return await client.leases.allocate(input);
  } catch (error) {
    const details = asAppError(error, 'COMMAND_FAILED').details;
    if (
      !replaceSettled ||
      !input.leaseId ||
      details?.reason !== LEASE_REASONS.idInUse.reason ||
      details.settled !== true
    ) {
      throw error;
    }
    return await client.leases.allocate({ ...input, leaseId: await replaceSettled(input.leaseId) });
  }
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
      // A hosted connection never switches targets by replacement: connect --force refuses it.
      state.cloudSession
        ? 'Active hosted connection is bound to a different target. Run disconnect, then connect with --target.'
        : 'Active remote connection is already bound to a different target. Re-run connect --force to replace it.',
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
