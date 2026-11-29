import { AppError } from '@agent-device/kernel/errors';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { createAgentDeviceClient } from '@agent-device/client';
import type { CliFlags } from '@agent-device/contracts/command';
import {
  buildRemoteConnectionRequestMetadata,
  readRemoteConnectionState,
  writeRemoteConnectionState,
  type CloudSessionBinding,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { remoteSessionRequiredError } from '@agent-device/contracts/lease-scope';
import {
  matchesHostedCloudAccount,
  resolveHostedCloudAccess,
  type HostedCloudAccess,
} from '../connection/cloud-access.ts';
import {
  lookupCloudSession,
  readCloudSessionRequest,
  type CloudSessionRequest,
  type CreatedCloudSession,
} from '../connection/cloud-session-api.ts';
import {
  bindOwnedCloudAttachment,
  readSavedCloudAttachment,
  writeCloudAttachment,
  type BoundCloudAttachment,
} from '../connection/cloud-attachment.ts';
import type { CloudAttachment } from '../connection/cloud-attachment-schema.ts';
import { hasHostedLimrunPlugin, stopHostedLimrunDaemon } from '../connection/cloud-limrun.ts';
import {
  cloudConnectionUnavailable,
  cloudRequestFingerprint,
  CLOUD_CONNECTION_REASONS,
  readCloudConnection,
  readProxyFrontAttachment,
  refuseContendedConnection,
  withConnectionLock,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from '../connection/cloud-connection-record.ts';
import {
  closeHostedGeneration,
  commitHostedGeneration,
  openHostedGeneration,
  releaseCloudConnection,
  rollForwardHostedCommit,
  sendHostedReceipt,
  stageHostedGeneration,
  stagedLeaseScope,
  type CloudConnectionRelease,
  type OpenedHostedGeneration,
} from '../connection/cloud-connect.ts';
import {
  HOSTED_CONNECT_BUDGET_MS,
  HOSTED_READINESS_REASONS,
  mintReadyTarget,
  startConnectBudget,
  type ConnectBudget,
} from '../connection/hosted-readiness.ts';
import { observeHostedGuest, type ProbeScope } from '../connection/hosted-readiness-probe.ts';
import { writeConnectProgress } from '../connection/cloud-connect-progress.ts';
import { resolveCloudSessionProfile } from '../connection/connect-provider-adapters.ts';
import {
  removeGeneratedRemoteConfigIfUnused,
  requireConnectionTarget,
} from '../connection/generated-config.ts';
import { writeStderr } from '../process-exit.ts';
import {
  acquireConnectionLease,
  createLeaseLedger,
  releaseProxyFrontConnectionLease,
} from './connection-lease-transaction.ts';
import type { ClientCommandHandler } from './router-types.ts';
import type { ResolvedConnectProfile } from '../connection/connect-provider-adapters.ts';

type ConnectionCommandParams = Parameters<ClientCommandHandler>[0];

export type CloudConnection = Omit<Parameters<typeof releaseCloudConnection>[0], 'client'>;

/** The result of the readiness check that a hosted connection publishes with. */
export type HostedReadiness = { elapsedMs: number | null };

/** What `connect` publishes for a hosted session: one stage, prove and commit operation. */
export type HostedPublication = {
  cloud: CreatedCloudSession & { binding: CloudSessionBinding };
  publish: (
    candidate: RemoteConnectionState,
  ) => Promise<{ state: RemoteConnectionState; readiness: HostedReadiness }>;
};

export type SaveConnectProfile = (
  params: ConnectionCommandParams,
  stateDir: string,
  resolved: ResolvedConnectProfile,
  publication: HostedPublication,
) => Promise<boolean>;

type WriteRevalidated = (
  params: ConnectionCommandParams,
  state: RemoteConnectionState,
  readiness: HostedReadiness,
) => Promise<boolean>;

export function leaseReleaseWarning(session: string, leaseReleaseError: string): string {
  return `Warning: the proxy front for session "${session}" did not confirm its lease release (${leaseReleaseError}); the lease ends when its heartbeats stop.`;
}

export function warnLeaseReleaseFailure(release: CloudConnectionRelease, session: string): void {
  if (release.leaseReleaseError) {
    writeStderr(`${leaseReleaseWarning(session, release.leaseReleaseError)}\n`);
  }
}

/**
 * `connect cloud`: authenticate first, then spend one budget on the lock, allocation, lease,
 * readiness check and publication. Success means the assigned device answered a fresh OS read.
 */
export async function connectHostedCloud(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  options: {
    save: SaveConnectProfile;
    writeRevalidated: WriteRevalidated;
    activeConnectionConflict: (previous: RemoteConnectionState) => AppError;
  },
): Promise<boolean> {
  const { flags, host } = params;
  if (flags.session === undefined) throw remoteSessionRequiredError(undefined);
  requireConnectionTarget(flags, 'mobile');
  // Refuse invalid options before sign-in.
  readCloudSessionRequest(flags);
  const hint = readCloudConnectionQuietly(location);
  // Sign-in time is outside the budget: the clock starts once a credential is in hand.
  const access = await resolveHostedCloudAccess({
    env: host.env,
    noLogin: flags.noLogin,
    stateDir: location.stateDir,
    interactive: true,
    savedOrigin: hint?.phase === 'pending' ? hint.origin : undefined,
  });
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.once('SIGINT', onInterrupt);
  const budget = startConnectBudget({
    totalMs: HOSTED_CONNECT_BUDGET_MS,
    cancel: interrupt.signal,
  });
  try {
    const connected = await withConnectionLock(
      location.stateDir,
      location.session,
      async () => {
        rollForwardHostedCommit(location);
        const previous = readRemoteConnectionState(location);
        // A direct connection ends with disconnect before a hosted one takes its name.
        if (previous && !previous.cloudSession) {
          throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.kindConflict.reason);
        }
        const record = readCloudConnection(location);
        const pending = record?.phase === 'pending' && !record.brokerReleased ? record : null;
        const accepts = pending
          ? pending.accepts
          : (await hasHostedLimrunPlugin(host.env))
            ? (['agent-device-daemon', 'limrun'] as const)
            : undefined;
        const request = readCloudSessionRequest(flags, accepts);
        const connection = { location, record, state: previous, host };
        if (!flags.force && (await isSameCommittedIntent(record, previous, request, access))) {
          return await revalidateHostedConnection(params, connection, budget, options);
        }
        if (previous && !pending && !flags.force) throw options.activeConnectionConflict(previous);
        if (record && !pending && !flags.force) {
          throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.pendingConflict.reason);
        }
        return await connectCloudProfile(params, connection, {
          pending,
          request,
          access,
          budget,
          save: options.save,
        });
      },
      () => refuseContendedConnection(location, 'connect'),
      {
        timeoutMs: budget.remainingMs(),
        signal: budget.signal,
        mapError: (error) => budget.stopError('lock', error) ?? error,
      },
    );
    // Outside the lock and after the result: the report never delays or fails the connection.
    const committed = readCloudConnectionQuietly(location);
    if (committed) await sendHostedReceipt(location, committed, access).catch(() => undefined);
    return connected;
  } finally {
    process.off('SIGINT', onInterrupt);
    budget.dispose();
  }
}

function readCloudConnectionQuietly(location: ConnectionLocation): CloudConnectionRecord | null {
  try {
    return readCloudConnection(location);
  } catch {
    // The locked read reports an unusable record.
    return null;
  }
}

/** The same options on a committed generation that the current account owns. */
async function isSameCommittedIntent(
  record: CloudConnectionRecord | null,
  state: RemoteConnectionState | null,
  request: CloudSessionRequest,
  access: HostedCloudAccess,
): Promise<boolean> {
  if (
    record?.phase !== 'committed' ||
    record.brokerReleased ||
    !record.id ||
    record.origin !== access.cloudBaseUrl ||
    record.fingerprint !== cloudRequestFingerprint(request) ||
    state?.cloudSession?.generation !== record.generation ||
    state.cloudSession.id !== record.id
  ) {
    return false;
  }
  if (record.accountBinding !== undefined) {
    if (matchesHostedCloudAccount(access, record.accountBinding)) return true;
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
  }
  // A record without an account binding proves ownership by its original create key.
  const found = await lookupCloudSession(access, record.generation).catch(() => undefined);
  if (found?.id === record.id && found.active) return true;
  throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
}

async function connectCloudProfile(
  params: ConnectionCommandParams,
  connection: CloudConnection,
  options: {
    pending: CloudConnectionRecord | null;
    request: CloudSessionRequest;
    access: HostedCloudAccess;
    budget: ConnectBudget;
    save: SaveConnectProfile;
  },
): Promise<boolean> {
  const { location, record, state, host } = connection;
  const { pending, access, budget } = options;
  // A forced hosted replacement ends the previous allocation before it creates the next one.
  if (!pending && (record || state?.cloudSession)) {
    warnLeaseReleaseFailure(
      await releaseCloudConnection({ ...connection, client: params.client }),
      location.session,
    );
  }
  const releaseStaged = (staged: CloudConnectionRecord) =>
    releaseStagedLease(params, location, staged);
  const opened = await openHostedGeneration({
    location,
    pending,
    request: options.request,
    access,
    budget,
    releaseStaged,
  });
  try {
    const resolved = await resolveCloudSessionProfile(
      { flags: params.flags, stateDir: location.stateDir, cwd: host.cwd, env: host.env },
      opened.session,
    );
    try {
      return await options.save(params, location.stateDir, resolved, {
        cloud: opened.session,
        publish: async (candidate) =>
          await publishHostedGeneration({ params, location, opened, candidate, budget }),
      });
    } finally {
      removeGeneratedRemoteConfigIfUnused({
        stateDir: location.stateDir,
        remoteConfigPath: resolved.remoteConfigPath,
      });
    }
  } catch (error) {
    await closeHostedGeneration({
      location,
      record: opened.record,
      access,
      error,
      budget,
      attached: true,
      releaseStaged,
    });
    throw error;
  }
}

/**
 * Stages the candidate under its generation, binds it as the next command will, takes its lease,
 * reads the guest, and commits. The scope and grant are saved before and after allocation, so a
 * stop or crash can release the exact lease.
 */
async function publishHostedGeneration(options: {
  params: ConnectionCommandParams;
  location: ConnectionLocation;
  opened: OpenedHostedGeneration;
  candidate: RemoteConnectionState;
  budget: ConnectBudget;
}): Promise<{ state: RemoteConnectionState; readiness: HostedReadiness }> {
  const { params, location, opened, budget } = options;
  const { record, session } = opened;
  keepCloudAttachment(location, session.attachment);
  const staged = { ...options.candidate, leaseId: stagedLeaseScope(record)?.leaseId };
  stageHostedGeneration(location, record.generation, staged);
  const bound = await bindOwnedCloudAttachment({
    host: params.host,
    flags: params.flags,
    location,
    session: session.binding,
  });
  const observed = await observeBoundGuest(params, bound, staged, budget, {
    onGranted: (granted) => stageHostedGeneration(location, record.generation, granted),
  });
  budget.assertOpen('publish');
  const ready = mintReadyTarget(record, {
    binding: session.binding,
    target: observed.target,
    leaseId: observed.state.leaseId,
    budget,
    resumed: opened.resumed,
  });
  commitHostedGeneration(location, ready, observed.state);
  return { state: observed.state, readiness: { elapsedMs: ready.elapsedMs } };
}

/** A resumed generation keeps the attachment it already holds when the broker replays it. */
function keepCloudAttachment(location: ConnectionLocation, attachment: CloudAttachment): void {
  try {
    writeCloudAttachment(location, attachment);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (JSON.stringify(readSavedCloudAttachment(location)) !== JSON.stringify(attachment)) {
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
    }
  }
}

const LEASE_RELEASE_TIMEOUT_MS = 5_000;

/**
 * Ends what a staged generation holds, before its attachment or record goes. A release the front
 * did not confirm throws, so the caller keeps the key, scope and attachment for a later attempt.
 */
async function releaseStagedLease(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  known: CloudConnectionRecord,
): Promise<void> {
  // The record on disk holds the lease id the binding proposed before it allocated.
  const record = readCloudConnectionQuietly(location) ?? known;
  const scope = stagedLeaseScope(record);
  const proxyFront = readProxyFrontAttachment(location);
  if (proxyFront && scope) {
    const release = await releaseProxyFrontConnectionLease(
      params.client,
      scope,
      proxyFront,
      LEASE_RELEASE_TIMEOUT_MS,
    );
    if (!release.released && !release.absent) {
      throw new AppError('COMMAND_FAILED', 'The proxy front did not confirm the lease release.');
    }
  }
  if (record.staged?.state.cloudSession?.transport === 'limrun') {
    await stopHostedLimrunDaemon(location, record.generation, params.host);
  }
}

async function observeBoundGuest(
  params: ConnectionCommandParams,
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  budget: ConnectBudget,
  options: { onGranted?: (state: RemoteConnectionState) => void; expectedId?: string } = {},
) {
  const platform = params.flags.platform;
  if (platform !== 'ios' && platform !== 'android') {
    throw new AppError('INVALID_ARGS', 'connect cloud requires --platform ios or android.');
  }
  const client = boundClient(params, bound, state);
  const leased = bound.proxyFront || bound.hostedLease !== undefined;
  let nextState = state;
  let leasedId: string | undefined;
  if (leased) {
    writeConnectProgress('waiting for lease', budget);
    budget.assertOpen('lease');
    const acquired = await acquireReadinessLease(client, bound, state, platform, budget);
    nextState = acquired.state;
    leasedId = acquired.flags.udid ?? acquired.flags.serial;
    options.onGranted?.(nextState);
  }
  writeConnectProgress('checking device', budget);
  const target = await observeHostedGuest(client, {
    platform,
    budget,
    scope: probeScope(bound, nextState, leased),
    // A lease names its device; the issuer binds the lease to it.
    ...(leased ? { leasedId } : { expectedId: options.expectedId }),
  });
  return { state: nextState, target };
}

/** Takes or renews the lease within the budget: allocation and heartbeat stop with it. */
async function acquireReadinessLease(
  client: AgentDeviceClient,
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  platform: 'ios' | 'android',
  budget: ConnectBudget,
): Promise<{ state: RemoteConnectionState; flags: CliFlags }> {
  // `--device` and `--os` chose the broker offering; the lease names the device from here on.
  const flags: CliFlags = {
    ...bound.flags,
    device: undefined,
    osVersion: undefined,
    session: state.session,
    platform,
  };
  try {
    // Allocates as the first `open` would, without an app: connect never sends `open` itself.
    const acquired = await acquireConnectionLease({
      command: PUBLIC_COMMANDS.open,
      client: withSignal(client, budget.signal),
      state,
      nextFlags: flags,
      positionals: [],
      leaseLedger: createLeaseLedger(),
      env: bound.host.env,
      hostedLease: bound.hostedLease,
      savedState: state.leaseId ? state : undefined,
    });
    return { state: acquired.state, flags };
  } catch (error) {
    const stop = budget.stopError('lease', error);
    if (stop) throw stop;
    if (error instanceof AppError) error.details = { ...error.details, stage: 'lease' };
    throw error;
  }
}

/** The lease and device calls of the readiness lease end when the connect budget ends. */
function withSignal(client: AgentDeviceClient, signal: AbortSignal): AgentDeviceClient {
  return {
    ...client,
    devices: { ...client.devices, list: (options) => client.devices.list({ ...options, signal }) },
    leases: {
      ...client.leases,
      allocate: (options) => client.leases.allocate({ ...options, signal }),
      heartbeat: (options) => client.leases.heartbeat({ ...options, signal }),
    },
  };
}

function boundClient(
  params: ConnectionCommandParams,
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
): AgentDeviceClient {
  const clientFor =
    params.clientFor ?? ((config, host) => createAgentDeviceClient(config, { host }));
  return clientFor(
    {
      session: state.session,
      stateDir: bound.daemonStateDir ?? params.flags.stateDir,
      daemonBaseUrl: bound.flags.daemonBaseUrl,
      daemonAuthToken: bound.flags.daemonAuthToken,
      daemonTransport: bound.flags.daemonTransport,
      tenant: state.tenant,
      runId: state.runId,
      ...buildRemoteConnectionRequestMetadata(state),
    },
    bound.host,
  );
}

/**
 * The probe reads under the connection's own session. On a fresh connection no session exists
 * there; on a revalidation an open app session keeps its runner, which a sessionless read on an
 * iOS simulator would stop.
 */
function probeScope(
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  leased: boolean,
): ProbeScope {
  return {
    session: state.session,
    daemonBaseUrl: bound.flags.daemonBaseUrl,
    daemonAuthToken: bound.flags.daemonAuthToken,
    daemonTransport: bound.flags.daemonTransport,
    ...(leased
      ? {
          tenant: state.tenant,
          runId: state.runId,
          leaseId: state.leaseId,
          leaseBackend: state.leaseBackend,
          ...buildRemoteConnectionRequestMetadata(state),
        }
      : {}),
  };
}

/**
 * An identical retry of a committed hosted connection reads its device again under the existing
 * binding and lease, and succeeds only on the device it committed. It sends no second receipt.
 */
async function revalidateHostedConnection(
  params: ConnectionCommandParams,
  connection: CloudConnection & { record: CloudConnectionRecord | null },
  budget: ConnectBudget,
  options: { writeRevalidated: WriteRevalidated },
): Promise<boolean> {
  const { location, state, record } = connection;
  const binding = state?.cloudSession;
  if (!state || !binding) throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  const bound = await bindOwnedCloudAttachment({
    host: params.host,
    flags: params.flags,
    location,
    session: binding,
  });
  const observed = await observeBoundGuest(params, bound, state, budget, {
    expectedId: record?.target?.id,
  });
  if (record?.target?.id !== undefined && observed.target.id !== record.target.id) {
    throw new AppError('COMMAND_FAILED', 'The hosted device changed after connect.', {
      reason: HOSTED_READINESS_REASONS.targetMismatch.reason,
      stage: 'probe',
    });
  }
  if (observed.state.leaseId !== state.leaseId) {
    writeRemoteConnectionState({ stateDir: location.stateDir, state: observed.state });
  }
  return await options.writeRevalidated(params, observed.state, {
    elapsedMs: budget.elapsedMs(),
  });
}
