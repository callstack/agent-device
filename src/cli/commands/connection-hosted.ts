import { AppError } from '@agent-device/kernel/errors';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { createAgentDeviceClient } from '@agent-device/client';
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
import { listCloudVendors } from '../connection/cloud-catalog.ts';
import { deliverReadinessReceipts } from '../connection/cloud-readiness-receipt.ts';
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
  type HostedLeaseScope,
} from '../connection/cloud-connection-record.ts';
import {
  connectCloudSession,
  releaseCloudConnection,
  stagedLeaseScope,
  type CloudConnectionRelease,
  type HostedConnectionGate,
} from '../connection/cloud-connect.ts';
import {
  OWNER_POOL_CONNECT_BUDGET_MS,
  PAID_CONNECT_BUDGET_MS,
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

/** What `connect` publishes for a hosted session once its device answered. */
export type HostedPublication = {
  cloud: CreatedCloudSession & { binding: CloudSessionBinding };
  beforeCommit: () => void;
  prove: (state: RemoteConnectionState) => Promise<{
    state: RemoteConnectionState;
    readiness: HostedReadiness;
    onCommitted: () => void;
  }>;
};

export type SaveConnectProfile = (
  params: ConnectionCommandParams,
  stateDir: string,
  resolved: ResolvedConnectProfile,
  publication: HostedPublication,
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
 * `connect cloud`: authenticate first, then spend one budget on the lock, allocation, lease, and
 * readiness check. Success means the assigned device answered a fresh OS read.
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
  const hint = readCloudConnectionHint(location);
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
  // A pending attempt keeps its saved cutoff; a new one learns its class before it allocates.
  const budget = startConnectBudget({
    totalMs: OWNER_POOL_CONNECT_BUDGET_MS,
    cancel: interrupt.signal,
  });
  try {
    const connected = await withConnectionLock(
      location.stateDir,
      location.session,
      async () => {
        const previous = readRemoteConnectionState(location);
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
          budget.limitTo(PAID_CONNECT_BUDGET_MS);
          return await revalidateHostedConnection(params, connection, budget, options);
        }
        if (previous?.cloudSession && !pending && !flags.force) {
          throw options.activeConnectionConflict(previous);
        }
        if (record && !pending && !flags.force) {
          throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.pendingConflict.reason);
        }
        if (!pending) await limitToRequestedClass(budget, request, access);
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
    // Outside the lock and after the result: the report never delays the connection.
    await deliverReadinessReceipts({ stateDir: location.stateDir, host, access });
    return connected;
  } finally {
    process.off('SIGINT', onInterrupt);
    budget.dispose();
  }
}

/**
 * Paid routes get 240 s and an owner pool 300 s. A named vendor that the hosted broker lists as a
 * paid vendor is paid; any other named vendor is an owner pool. No vendor means paid routing.
 */
async function limitToRequestedClass(
  budget: ConnectBudget,
  request: CloudSessionRequest,
  access: HostedCloudAccess,
): Promise<void> {
  if (request.vendor === undefined) return budget.limitTo(PAID_CONNECT_BUDGET_MS);
  const paid = await listCloudVendors(access.cloudBaseUrl, access.accessToken).then(
    (rows) => rows.some((row) => row.vendor === request.vendor),
    () => true,
  );
  if (paid) budget.limitTo(PAID_CONNECT_BUDGET_MS);
}

function readCloudConnectionHint(location: ConnectionLocation): CloudConnectionRecord | null {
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
  const { pending, request, access, budget } = options;
  if (!pending && (record || state?.cloudSession)) {
    warnLeaseReleaseFailure(
      await releaseCloudConnection({ ...connection, client: params.client }),
      location.session,
    );
  }
  // A hosted candidate replaces a direct connection only once its device answered.
  const replacingDirect = state !== null && !state.cloudSession;
  const connectParams = replacingDirect
    ? { ...params, flags: { ...params.flags, force: true } }
    : params;
  return await connectCloudSession({
    location,
    pending,
    request,
    access,
    budget,
    releaseStaged: (staged) => releaseStagedLease(params, location, staged),
    attach: async (session, gate) => {
      const { stateDir } = location;
      const resolved = await resolveCloudSessionProfile(
        { flags: connectParams.flags, stateDir, cwd: host.cwd, env: host.env },
        session,
      );
      try {
        return await options.save(connectParams, stateDir, resolved, {
          cloud: session,
          beforeCommit: () => keepCloudAttachment(location, session.attachment),
          prove: async (candidate) =>
            await proveHostedConnection({
              params: connectParams,
              location,
              binding: session.binding,
              candidate,
              resumedLeaseId: stagedLeaseScope(pending)?.leaseId,
              budget,
              gate,
            }),
        });
      } finally {
        removeGeneratedRemoteConfigIfUnused({
          stateDir,
          remoteConfigPath: resolved.remoteConfigPath,
        });
      }
    },
  });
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

/** Ends what a staged generation holds, before its attachment or record goes. */
async function releaseStagedLease(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  known: CloudConnectionRecord,
): Promise<void> {
  // The record on disk holds the lease id the binding proposed before it allocated.
  let record = known;
  try {
    record = readCloudConnection(location) ?? known;
  } catch {
    // Release what this process knows.
  }
  const scope = stagedLeaseScope(record);
  const proxyFront = readProxyFrontAttachment(location);
  if (proxyFront && scope) {
    await releaseProxyFrontConnectionLease(
      params.client,
      scope,
      proxyFront,
      LEASE_RELEASE_TIMEOUT_MS,
    );
  }
  if (record.staged?.binding.transport === 'limrun') {
    await stopHostedLimrunDaemon(location, record.generation, params.host);
  }
}

const LEASE_RELEASE_TIMEOUT_MS = 5_000;

/**
 * Stages the candidate scope, binds the generation as the next command will, takes its lease, and
 * reads the guest. The scope and grant are saved before and after allocation, so a stop or crash
 * can release the exact lease. The caller ends the staged lease when this fails.
 */
async function proveHostedConnection(options: {
  params: ConnectionCommandParams;
  location: ConnectionLocation;
  binding: CloudSessionBinding;
  candidate: RemoteConnectionState;
  resumedLeaseId: string | undefined;
  budget: ConnectBudget;
  gate: HostedConnectionGate;
}): Promise<{
  state: RemoteConnectionState;
  readiness: HostedReadiness;
  onCommitted: () => void;
}> {
  const { params, location, binding, budget, gate } = options;
  const candidate = { ...options.candidate, leaseId: options.resumedLeaseId };
  gate.stage(leaseScopeOf(candidate));
  const bound = await bindOwnedCloudAttachment({
    host: params.host,
    flags: params.flags,
    location,
    session: binding,
  });
  const observed = await observeBoundGuest(params, bound, candidate, budget, (granted) =>
    gate.stage(leaseScopeOf(granted)),
  );
  const ready = gate.ready({ target: observed.target, leaseId: observed.state.leaseId });
  return {
    state: observed.state,
    readiness: { elapsedMs: ready.elapsedMs },
    onCommitted: () => gate.commit(ready, observed.state),
  };
}

function leaseScopeOf(state: RemoteConnectionState): HostedLeaseScope {
  const { tenant, runId, leaseBackend, leaseProvider, clientId, deviceKey, leaseId } = state;
  return { tenant, runId, leaseBackend, leaseProvider, clientId, deviceKey, leaseId };
}

async function observeBoundGuest(
  params: ConnectionCommandParams,
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  budget: ConnectBudget,
  onGranted?: (state: RemoteConnectionState) => void,
) {
  const platform = params.flags.platform;
  if (platform !== 'ios' && platform !== 'android') {
    throw new AppError('INVALID_ARGS', 'connect cloud requires --platform ios or android.');
  }
  const client = boundClient(params, bound, state);
  const leased = bound.proxyFront || bound.hostedLease !== undefined;
  let nextState = state;
  if (leased) {
    writeConnectProgress('waiting for lease', budget);
    budget.assertOpen('lease');
    nextState = await acquireReadinessLease(client, bound, state, platform, budget);
    onGranted?.(nextState);
  }
  writeConnectProgress('checking device', budget);
  const target = await observeHostedGuest(client, {
    platform,
    budget,
    leased,
    scope: probeScope(bound, nextState, leased),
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
): Promise<RemoteConnectionState> {
  try {
    // Allocates as the first `open` would, without an app: connect never sends `open` itself.
    const acquired = await acquireConnectionLease({
      command: PUBLIC_COMMANDS.open,
      client: withSignal(client, budget.signal),
      state,
      nextFlags: { ...bound.flags, session: state.session, platform },
      positionals: [],
      leaseLedger: createLeaseLedger(),
      env: bound.host.env,
      hostedLease: bound.hostedLease,
      savedState: state.leaseId ? state : undefined,
    });
    return acquired.state;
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
 * there; on a revalidation the open app session keeps its runner, which a sessionless read on an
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

type WriteRevalidated = (
  params: ConnectionCommandParams,
  state: RemoteConnectionState,
  readiness: HostedReadiness,
) => Promise<boolean>;

/**
 * An identical retry of a committed hosted connection reads its device again under the existing
 * binding and lease, then reports the same connection. It sends no second receipt.
 */
async function revalidateHostedConnection(
  params: ConnectionCommandParams,
  connection: CloudConnection,
  budget: ConnectBudget,
  options: { writeRevalidated: WriteRevalidated },
): Promise<boolean> {
  const { location, state } = connection;
  const binding = state?.cloudSession;
  if (!state || !binding) throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  const bound = await bindOwnedCloudAttachment({
    host: params.host,
    flags: params.flags,
    location,
    session: binding,
  });
  const observed = await observeBoundGuest(params, bound, state, budget);
  if (observed.state.leaseId !== state.leaseId) {
    writeRemoteConnectionState({ stateDir: location.stateDir, state: observed.state });
  }
  return await options.writeRevalidated(params, observed.state, {
    elapsedMs: budget.elapsedMs(),
  });
}
