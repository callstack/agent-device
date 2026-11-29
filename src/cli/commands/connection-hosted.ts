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
import { resolveHostedCloudAccess, type HostedCloudAccess } from '../connection/cloud-access.ts';
import {
  readCloudSessionRequest,
  type CloudSessionRequest,
  type CreatedCloudSession,
} from '../connection/cloud-session-api.ts';
import {
  bindOwnedCloudAttachment,
  writeCloudAttachment,
  type BoundCloudAttachment,
} from '../connection/cloud-attachment.ts';
import { hasHostedLimrunPlugin, stopHostedLimrunDaemon } from '../connection/cloud-limrun.ts';
import {
  cloudConnectionUnavailable,
  cloudRequestFingerprint,
  CLOUD_CONNECTION_REASONS,
  readCloudConnection,
  refuseContendedConnection,
  withConnectionLock,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from '../connection/cloud-connection-record.ts';
import {
  connectCloudSession,
  releaseCloudConnection,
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
import { acquireConnectionLease, createLeaseLedger } from './connection-lease-transaction.ts';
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
    writeRevalidated: (
      params: ConnectionCommandParams,
      state: RemoteConnectionState,
      readiness: HostedReadiness,
    ) => Promise<boolean>;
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
  const budget = startConnectBudget({
    totalMs: flags.vendor ? OWNER_POOL_CONNECT_BUDGET_MS : PAID_CONNECT_BUDGET_MS,
    cancel: interrupt.signal,
  });
  try {
    return await withConnectionLock(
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
        if (!flags.force && isSameCommittedIntent(record, previous, request, access)) {
          return await revalidateHostedConnection(
            params,
            { ...connection, record },
            budget,
            options,
          );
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
  } finally {
    process.off('SIGINT', onInterrupt);
    budget.dispose();
  }
}

function readCloudConnectionHint(location: ConnectionLocation): CloudConnectionRecord | null {
  try {
    return readCloudConnection(location);
  } catch {
    // The locked read reports an unusable record.
    return null;
  }
}

function isSameCommittedIntent(
  record: CloudConnectionRecord | null,
  state: RemoteConnectionState | null,
  request: CloudSessionRequest,
  access: HostedCloudAccess,
): record is CloudConnectionRecord {
  return (
    record?.phase === 'committed' &&
    !record.brokerReleased &&
    record.origin === access.cloudBaseUrl &&
    record.fingerprint === cloudRequestFingerprint(request) &&
    state?.cloudSession?.generation === record.generation &&
    state.cloudSession.id === record.id
  );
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
  const replacingDirect = pending && state && !state.cloudSession;
  const connectParams = replacingDirect
    ? { ...params, flags: { ...params.flags, force: true } }
    : params;
  return await connectCloudSession({
    location,
    pending,
    request,
    access,
    budget,
    attach: async (session, gate) => {
      if (!isProxyFront(session)) budget.limitTo(PAID_CONNECT_BUDGET_MS);
      const { stateDir } = location;
      const resolved = await resolveCloudSessionProfile(
        { flags: connectParams.flags, stateDir, cwd: host.cwd, env: host.env },
        session,
      );
      try {
        return await options.save(connectParams, stateDir, resolved, {
          cloud: session,
          beforeCommit: () => writeCloudAttachment(location, session.attachment),
          prove: async (staged) =>
            await proveHostedConnection({
              params: connectParams,
              location,
              binding: session.binding,
              state: staged,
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

function isProxyFront(session: CreatedCloudSession): boolean {
  return (
    session.attachment.kind === 'agent-device-daemon' &&
    session.attachment.leasing === 'proxy-front'
  );
}

/**
 * Binds the staged generation as the next command will, takes its lease, and reads the guest. On
 * failure the lease this attempt allocated is released and the attachment daemon is stopped.
 */
async function proveHostedConnection(options: {
  params: ConnectionCommandParams;
  location: ConnectionLocation;
  binding: CloudSessionBinding;
  state: RemoteConnectionState;
  budget: ConnectBudget;
  gate: HostedConnectionGate;
}): Promise<{
  state: RemoteConnectionState;
  readiness: HostedReadiness;
  onCommitted: () => void;
}> {
  const { params, location, binding, budget, gate } = options;
  const ledger = createLeaseLedger();
  let bound: BoundCloudAttachment | undefined;
  try {
    bound = await bindOwnedCloudAttachment(
      { host: params.host, flags: params.flags, location, session: binding },
      'staged',
    );
    const observed = await observeBoundGuest(params, bound, options.state, budget, ledger);
    const ready = gate.ready({ target: observed.target, leaseId: observed.state.leaseId });
    return {
      state: observed.state,
      readiness: { elapsedMs: ready.elapsedMs },
      onCommitted: () => {
        gate.commit(ready);
        ledger.transfer(observed.state.leaseId);
      },
    };
  } catch (error) {
    const failure = await ledger.releaseOwnedOnFailure(error);
    if (bound?.daemonStateDir) {
      writeConnectProgress('cleaning up', budget);
      await stopHostedLimrunDaemon(location, binding.generation, params.host).catch(
        () => undefined,
      );
    }
    throw failure;
  }
}

async function observeBoundGuest(
  params: ConnectionCommandParams,
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  budget: ConnectBudget,
  ledger: ReturnType<typeof createLeaseLedger>,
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
    const leaseFlags = { ...bound.flags, session: state.session, platform };
    // Allocates as the first `open` would, without an app: connect never sends `open` itself.
    const acquired = await acquireConnectionLease({
      command: PUBLIC_COMMANDS.open,
      client,
      state,
      nextFlags: leaseFlags,
      positionals: [],
      leaseLedger: ledger,
      env: bound.host.env,
      hostedLease: bound.hostedLease,
      savedState: state.leaseId ? state : undefined,
    }).catch((error: unknown) => {
      throw budget.stopError('lease', error) ?? error;
    });
    nextState = acquired.state;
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
 * A leased route reads under the connection's own session, where the lease names the device. An
 * unleased route reads under a private session address with an explicit device selector.
 */
function probeScope(
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  leased: boolean,
): ProbeScope {
  return {
    session: leased ? state.session : `${state.session}-readiness`,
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
 * binding and lease, then reports the same connection. It sends no second receipt.
 */
async function revalidateHostedConnection(
  params: ConnectionCommandParams,
  connection: CloudConnection & { record: CloudConnectionRecord },
  budget: ConnectBudget,
  options: {
    writeRevalidated: (
      params: ConnectionCommandParams,
      state: RemoteConnectionState,
      readiness: HostedReadiness,
    ) => Promise<boolean>;
  },
): Promise<boolean> {
  const { location, state } = connection;
  const binding = state?.cloudSession;
  if (!state || !binding) throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  const ledger = createLeaseLedger();
  try {
    const bound = await bindOwnedCloudAttachment(
      { host: params.host, flags: params.flags, location, session: binding },
      'committed',
    );
    const observed = await observeBoundGuest(params, bound, state, budget, ledger);
    if (observed.state.leaseId !== state.leaseId) {
      writeRemoteConnectionState({
        stateDir: location.stateDir,
        state: observed.state,
        onSessionRecordCommitted: () => ledger.transfer(observed.state.leaseId),
      });
    }
    return await options.writeRevalidated(params, observed.state, {
      elapsedMs: budget.elapsedMs(),
    });
  } catch (error) {
    throw await ledger.releaseOwnedOnFailure(error);
  }
}
