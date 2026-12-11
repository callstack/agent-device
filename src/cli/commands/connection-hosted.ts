import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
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
  assertCloudConnectionCaller,
  matchesHostedCloudAccount,
  resolveHostedCloudAccess,
  type HostedCloudAccess,
} from '../connection/cloud-access.ts';
import {
  readCloudSessionRequest,
  type CloudSessionRequest,
  type CreatedCloudSession,
} from '../connection/cloud-session-api.ts';
import { cloudReceiptDevice, type CloudReceiptDevice } from '../connection/cloud-session-labels.ts';
import { reattachCloudSession } from '../connection/cloud-session-reattach.ts';
import { READINESS_MAX_WAIT_MS, waitForCloudReadiness } from '../connection/cloud-readiness.ts';
import {
  bindOwnedCloudAttachment,
  readSavedCloudAttachment,
  replacePluginAttachment,
  writeCloudAttachment,
  type BoundCloudAttachment,
} from '../connection/cloud-attachment.ts';
import {
  inspectHostedAttachment,
  stopHostedPluginDaemon,
} from '../connection/cloud-plugin-attachment.ts';
import {
  attachmentInput,
  type PluginCloudAttachment,
} from '../connection/cloud-attachment-schema.ts';
import {
  cloudConnectionUnavailable,
  cloudRequestFingerprint,
  CLOUD_CONNECTION_FORGET_HINT,
  CLOUD_CONNECTION_REASONS,
  cloudSessionEnded,
  readCloudConnection,
  refuseContendedConnection,
  removeCloudConnection,
  withConnectionLock,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from '../connection/cloud-connection-record.ts';
import {
  sendReceiptWithin,
  cleanupFailureCodes,
  closeHostedGeneration,
  commitHostedGeneration,
  forgetUncommittedGeneration,
  openHostedGeneration,
  releaseCloudConnection,
  releaseUncommittedLease,
  verifyUncommittedGenerationCleanup,
  type CloudConnectionRelease,
  type HostedGenerationClose,
  type OpenedHostedGeneration,
} from '../connection/cloud-connect.ts';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  HOSTED_CONNECT_BUDGET_MS,
  HOSTED_READINESS_REASONS,
  mintReadyTarget,
  startConnectBudget,
  type ConnectBudget,
  type ProbedTarget,
} from '../connection/hosted-readiness.ts';
import { observeHostedGuest, type ProbeScope } from '../connection/hosted-readiness-probe.ts';
import { writeConnectProgress } from '../connection/cloud-connect-progress.ts';
import {
  reportConnectTimings,
  startConnectTimings,
  type ConnectTiming,
  type ConnectTimings,
} from '../connection/connect-timings.ts';
import { resolveCloudSessionProfile } from '../connection/connect-provider-adapters.ts';
import { inferVendorPlatform } from '../connection/cloud-catalog.ts';
import { prepareCloudSessionRequest } from '../connection/cloud-session-request.ts';
import {
  removeGeneratedRemoteConfigIfUnused,
  requireConnectionTarget,
} from '../connection/generated-config.ts';
import { writeStderr } from '../process-exit.ts';
import { ensureDeviceRouterPlugins } from '../connection/device-router-plugins.ts';
import { isUnexpectedCloudApiAnswer, showsCloudServerProse } from '../cloud-response.ts';
import { acquireConnectionLease, createLeaseLedger } from './connection-lease-transaction.ts';
import { refusedGrantOf } from './hosted-lease-target.ts';
import type { ClientCommandHandler } from './router-types.ts';
import { reconcileHostedLease } from './connection-runtime.ts';
import type { ResolvedConnectProfile } from '../connection/connect-provider-adapters.ts';
import { grantedLeaseDevice } from './proxy-lease-device.ts';

type ConnectionCommandParams = Parameters<ClientCommandHandler>[0];

export type CloudConnection = Omit<Parameters<typeof releaseCloudConnection>[0], 'client'>;

/** The result of the readiness check that a hosted connection publishes with. */
export type HostedReadiness = {
  elapsedMs: number;
  device?: CloudReceiptDevice;
  timings: readonly ConnectTiming[];
};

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

function warnLeaseReleaseFailure(release: CloudConnectionRelease, session: string): void {
  if (release.leaseReleaseError) {
    writeStderr(`${leaseReleaseWarning(session, release.leaseReleaseError)}\n`);
  }
}

/**
 * `connect cloud`: authenticate first, then spend one budget on the lock, allocation, lease,
 * readiness check and publication. Success means the assigned device answered a fresh OS read.
 * A connect is never resumed: a stop, a failure, or a crash leaves cleanup to best effort.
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
  // A --vendor without --platform takes its platform from the catalog after sign-in.
  const vendor = flags.platform === undefined ? flags.vendor?.trim() : undefined;
  // Refuse invalid options before sign-in. Any platform stands in for one the catalog supplies.
  readCloudSessionRequest(vendor ? { ...flags, platform: 'android' } : flags);
  const timings = startConnectTimings();
  try {
    // Sign-in time is outside the budget: the clock and the Ctrl-C scope start once a credential is
    // in hand, and cover every request after it, the catalog read for a vendor's platform included.
    const access = await timings.measure('auth', () =>
      resolveHostedCloudAccess({
        env: host.env,
        noLogin: flags.noLogin,
        stateDir: location.stateDir,
        interactive: true,
      }),
    );
    // After sign-in, so a connect without cloud access never runs npm. The budget starts later.
    await ensureDeviceRouterPlugins(host.env, writeStderr);
    return await connectSignedIn(params, location, { ...options, access, timings, vendor });
  } finally {
    // A failed connect reports the stages it ran too.
    reportConnectTimings(timings, location.session);
  }
}

type SignedInOptions = {
  save: SaveConnectProfile;
  writeRevalidated: WriteRevalidated;
  activeConnectionConflict: (previous: RemoteConnectionState) => AppError;
  access: HostedCloudAccess;
  timings: ConnectTimings;
  vendor?: string;
};

/**
 * Before the readiness check: the request the check and the booking share, and the generation the
 * booking replaces, whose session the check ignores. A changed generation needs a new check.
 */
type NeedsReadiness = {
  readonly request: CloudSessionRequest;
  readonly replaces: boolean;
  readonly replaced?: string;
};
const MAX_READINESS_ROUNDS = 3;

/**
 * One Ctrl-C signal from here to the booking. A new booking first checks the account outside the
 * lock with the budget paused, then the locked step runs again with the rest and checks anew.
 */
async function connectSignedIn(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  options: SignedInOptions,
): Promise<boolean> {
  const { flags, host } = params;
  const { access, timings } = options;
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.once('SIGINT', onInterrupt);
  // The reported ready time runs from here, across a pause for the account.
  const origin = performance.now();
  const startBudget = (totalMs: number) =>
    startConnectBudget({ totalMs, cancel: interrupt.signal, origin });
  let budget = startBudget(HOSTED_CONNECT_BUDGET_MS);
  try {
    if (options.vendor) {
      flags.platform = await inferVendorPlatform(access, options.vendor, budget);
    }
    let connected = await lockedConnect(params, location, options, budget);
    // One account wait for the whole connect: a recheck after a changed replacement gets the rest.
    let accountWaitEndsAt: number | undefined;
    for (let round = 0; typeof connected === 'object'; round += 1) {
      // The replaced connection keeps changing between the passes, so no answer holds.
      if (round === MAX_READINESS_ROUNDS) {
        throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
      }
      const prepared = connected;
      // The account check and any wait pause the budget; the booking resumes with what is left.
      const remainingMs = budget.remainingMs();
      budget.dispose();
      accountWaitEndsAt ??= performance.now() + READINESS_MAX_WAIT_MS;
      await waitForCloudReadiness(access, prepared.request, {
        env: host.env,
        json: Boolean(flags.json),
        cancel: interrupt.signal,
        replaces: prepared.replaces,
        endsAt: accountWaitEndsAt,
      });
      budget = startBudget(remainingMs);
      connected = await lockedConnect(params, location, options, budget, prepared);
    }
    // After the result and outside the lock, within a short cap; a late report stays saved.
    const committed = readCloudConnectionQuietly(location);
    if (committed) {
      await timings.measure('receipt', () => sendReceiptWithin(location, committed, access));
    }
    return connected === true;
  } finally {
    process.off('SIGINT', onInterrupt);
    budget.dispose();
  }
}

/**
 * A new booking, a forced replacement included, under the lock. It waits for the account first, so
 * a blocked account never loses the connection it replaces; a switch of target is refused before.
 */
async function bookHostedConnection(
  params: ConnectionCommandParams,
  connection: CloudConnection & { record: CloudConnectionRecord | null },
  options: SignedInOptions,
  booking: { request: CloudSessionRequest; budget: ConnectBudget },
  prepared: NeedsReadiness | undefined,
): Promise<boolean | NeedsReadiness> {
  const replaced = connection.record?.generation ?? connection.state?.cloudSession?.generation;
  const replaces = Boolean(connection.record || connection.state?.cloudSession);
  if (replaces) refuseForcedTargetSwitch(params.flags, connection.state);
  // A readiness answer holds only for the generation it ignored the session of.
  if (!prepared || prepared.replaces !== replaces || prepared.replaced !== replaced) {
    return { request: booking.request, replaces, ...(replaced === undefined ? {} : { replaced }) };
  }
  // A forced hosted replacement ends the previous allocation before it creates the next one.
  if (replaces) {
    warnLeaseReleaseFailure(
      await options.timings.measure('cleanup', () =>
        releaseCloudConnection({ ...connection, client: params.client }),
      ),
      connection.location.session,
    );
  }
  return await connectCloudProfile(params, connection.location, { ...booking, ...options });
}

/**
 * Under the lock: refuses conflicts, cleans up, revalidates, or books. The checks run again on each
 * pass; `prepared` is the request the readiness check used, which the booking then sends.
 */
async function lockedConnect(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  options: SignedInOptions,
  budget: ConnectBudget,
  prepared?: NeedsReadiness,
): Promise<boolean | NeedsReadiness> {
  const { flags, host } = params;
  const { access, timings } = options;
  const endLockWait = timings.begin('lock');
  return await withConnectionLock(
    location.stateDir,
    location.session,
    async () => {
      endLockWait();
      // A direct connection ends with disconnect before a hosted one takes its name.
      const direct = readRemoteConnectionState(location);
      if (direct && !direct.cloudSession) {
        throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.kindConflict.reason);
      }
      // Another identity's booking is refused before it is cleaned up, compared or replaced,
      // even after its broker release. An unbound record still proves its owner to the broker.
      const existing = readCloudConnectionQuietly(location);
      const savedOrigin = existing?.origin ?? direct?.cloudSession?.baseUrl;
      if (savedOrigin) assertCloudConnectionCaller(existing ?? { origin: savedOrigin }, access);
      // A connect that a crash interrupted is cleaned up, never adopted.
      await cleanUncommittedGeneration(params, location, access, timings);
      const previous = readRemoteConnectionState(location);
      const record = readCloudConnection(location);
      const request = prepared?.request ?? (await prepareCloudSessionRequest(flags, host, timings));
      const connection = { location, record, state: previous, host };
      if (record && !flags.force) {
        if (!isSameCommittedIntent(record, previous, request, access)) {
          throw previous
            ? options.activeConnectionConflict(previous)
            : cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.pendingConflict.reason);
        }
        return await revalidateHostedConnection(params, connection, budget, options);
      }
      return await bookHostedConnection(params, connection, options, { request, budget }, prepared);
    },
    () => refuseContendedConnection(location, 'connect'),
    {
      timeoutMs: budget.remainingMs(),
      signal: budget.signal,
      mapError: (error) => budget.stopError('lock', error) ?? error,
    },
  ).finally(endLockWait);
}

/**
 * The cloud API decides a session's target only after it allocates, and a forced replacement ends
 * the active booking first. So a `--target` other than the active connection's is refused before
 * that teardown, and the working booking stays: switching targets takes `disconnect` first. A booking
 * without a readable connection state has an unknown target, and a `--target` is refused for it too.
 */
function refuseForcedTargetSwitch(flags: CliFlags, previous: RemoteConnectionState | null): void {
  // A missing connection state leaves the leftover booking's target unknown, so no target matches it.
  const active = previous?.target ?? 'unknown';
  if (!flags.target || flags.target === active) return;
  throw new AppError(
    'INVALID_ARGS',
    `connect --force cannot switch the active ${active} connection to ${flags.target}.`,
    {
      target: flags.target,
      active,
      hint: 'Run agent-device disconnect --session <name> first, then connect with --target.',
    },
  );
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
function isSameCommittedIntent(
  record: CloudConnectionRecord,
  state: RemoteConnectionState | null,
  request: CloudSessionRequest,
  access: HostedCloudAccess,
): boolean {
  const same =
    record.phase === 'committed' &&
    !record.brokerReleased &&
    record.origin === access.cloudBaseUrl &&
    record.fingerprint === cloudRequestFingerprint(request) &&
    state?.cloudSession?.generation === record.generation &&
    state.cloudSession.id === record.id;
  if (
    same &&
    !(record.accountBinding && matchesHostedCloudAccount(access, record.accountBinding))
  ) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
  }
  return same;
}

const CLEANUP_TIMEOUT_MS = 15_000;
const UNCONFIRMED_CLEANUP_HINT =
  'Run agent-device disconnect --session <name> to end what this connect left. If the hosted broker is still allocating, retry it after a minute; the lease and session also expire on their own.';

/**
 * The cleanup guidance for a failed connect. A wrong origin and a server refusal keep their own hint
 * in front: a refusal's hint can be its only explanation.
 */
function unconfirmedCleanupHint(error: AppError): string {
  const hint = error.details?.hint;
  if (isUnexpectedCloudApiAnswer(error)) {
    return `${String(hint)} Then run connect again: it first retries the cleanup, because this connect may have started a session.`;
  }
  // An account refusal's step follows the cleanup guidance in the terminal only (see failure-output.ts).
  if (error.code === 'ACCOUNT_ACTION_REQUIRED') return UNCONFIRMED_CLEANUP_HINT;
  return showsCloudServerProse(error) && typeof hint === 'string'
    ? `${hint} ${UNCONFIRMED_CLEANUP_HINT}`
    : UNCONFIRMED_CLEANUP_HINT;
}

/**
 * Ends an uncommitted generation that an earlier connect left. Its record, with the booking id and
 * recovery key, stays until the release is confirmed, and no new booking starts before that.
 */
async function cleanUncommittedGeneration(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  access: HostedCloudAccess,
  timings: ConnectTimings,
): Promise<void> {
  const record = readCloudConnectionQuietly(location);
  if (!record || record.phase === 'committed') return;
  const outcome = await timings.measure('cleanup', async () => {
    const plan = await verifyUncommittedGenerationCleanup(location, record, access, params.host);
    if (plan.kind === 'clear-reservation') return plan;
    return await closeWithin(params, location, access, plan.proven);
  });
  if (outcome.kind === 'clear-reservation') {
    if (readCloudConnectionQuietly(location)?.generation === record.generation) {
      removeCloudConnection(location);
    }
    return;
  }
  if (outcome.kind !== 'released') throw leftoverCleanupFailure(outcome.cause);
  forgetUncommittedGeneration(location, record);
}

const LEFTOVER_CLEANUP_HINT = `Run agent-device disconnect --session <name> or this connect again to retry ending it. A new session starts only after that is confirmed. ${CLOUD_CONNECTION_FORGET_HINT}`;

/**
 * A typed cleanup failure keeps its code, reason and status; anything else reports the rollback as
 * unconfirmed. A front or broker can echo a credential in its own text, so none of it is kept.
 */
function leftoverCleanupFailure(cause: unknown): AppError {
  const failure = cleanupFailureCodes(cause);
  return new AppError(
    failure.code ?? 'COMMAND_FAILED',
    'Could not confirm that the session an earlier connect left has ended.',
    {
      reason: failure.reason ?? CLOUD_CONNECTION_REASONS.rollbackFailed.reason,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      cleanup: 'unconfirmed',
      hint: LEFTOVER_CLEANUP_HINT,
    },
  );
}

/**
 * Closes the uncommitted generation within its own small bound, independent of the budget. Once
 * the bound passes, the caller leaves the lock, so the close drops any late result.
 */
async function closeWithin(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  access: HostedCloudAccess,
  proven?: { id: string; active: boolean },
): Promise<HostedGenerationClose> {
  const abandoned = new AbortController();
  const close = () =>
    closeHostedGeneration(
      location,
      access,
      () => releaseLease(params, location, abandoned.signal),
      abandoned.signal,
      proven,
    );
  const outcome = await settleWithin(close, CLEANUP_TIMEOUT_MS).catch((error: unknown) => ({
    kind: 'failed' as const,
    cause: error,
  }));
  if (outcome.kind === 'settled') return outcome.value;
  abandoned.abort();
  return { kind: 'unconfirmed', cause: outcome.kind === 'failed' ? outcome.cause : undefined };
}

async function connectCloudProfile(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  options: {
    request: CloudSessionRequest;
    access: HostedCloudAccess;
    budget: ConnectBudget;
    timings: ConnectTimings;
    save: SaveConnectProfile;
  },
): Promise<boolean> {
  const { access, budget, timings } = options;
  try {
    const opened = await timings.measure('create', () =>
      openHostedGeneration({ location, ...options }),
    );
    const resolved = await timings.measure('attach', () =>
      resolveCloudSessionProfile(
        {
          flags: params.flags,
          stateDir: location.stateDir,
          cwd: params.host.cwd,
          env: params.host.env,
        },
        opened.session,
      ),
    );
    try {
      return await options.save(params, location.stateDir, resolved, {
        cloud: opened.session,
        publish: async (candidate) =>
          await publishHostedGeneration({ params, location, opened, candidate, budget, timings }),
      });
    } finally {
      removeGeneratedRemoteConfigIfUnused({
        stateDir: location.stateDir,
        remoteConfigPath: resolved.remoteConfigPath,
      });
    }
  } catch (error) {
    const record = readCloudConnectionQuietly(location);
    const cleanup = (await timings.measure('cleanup', () => closeWithin(params, location, access)))
      .kind;
    if (record && cleanup === 'released') forgetUncommittedGeneration(location, record);
    if (error instanceof AppError) {
      error.details = {
        ...error.details,
        cleanup,
        ...(cleanup === 'unconfirmed' ? { hint: unconfirmedCleanupHint(error) } : {}),
      };
    }
    throw error;
  }
}

/**
 * Writes the candidate state, which the pending record keeps every other command off, binds it as
 * the next command will, takes its lease, reads the guest, and commits.
 */
async function publishHostedGeneration(options: {
  params: ConnectionCommandParams;
  location: ConnectionLocation;
  opened: OpenedHostedGeneration;
  candidate: RemoteConnectionState;
  budget: ConnectBudget;
  timings: ConnectTimings;
}): Promise<{ state: RemoteConnectionState; readiness: HostedReadiness }> {
  const { params, location, opened, candidate, budget, timings } = options;
  const { record, session } = opened;
  const bound = await timings.measure('attach', () =>
    stageHostedAttachment(params, location, opened, candidate),
  );
  const observed = await observeBoundGuest(params, bound, candidate, budget, timings, {
    // The grant is saved at once, so a stop releases the exact lease.
    onGranted: (state) => writeRemoteConnectionState({ stateDir: location.stateDir, state }),
  });
  const ready = await timings.measure('commit', async () => {
    budget.assertOpen('publish');
    const minted = mintReadyTarget(record, {
      binding: session.binding,
      target: observed.target,
      leaseId: observed.state.leaseId,
      budget,
    });
    commitHostedGeneration(location, minted, observed.state, {
      device: observed.device,
      timings: timings.receiptTimings(),
    });
    return minted;
  });
  return {
    state: observed.state,
    readiness: {
      elapsedMs: ready.elapsedMs,
      ...(observed.device ? { device: observed.device } : {}),
      timings: timings.entries(),
    },
  };
}

/** Saves the attachment and the candidate state, then binds the attachment as commands will. */
async function stageHostedAttachment(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  { record, session }: OpenedHostedGeneration,
  candidate: RemoteConnectionState,
): Promise<BoundCloudAttachment> {
  writeCloudAttachment(location, session.attachment, session.binding.generation);
  if (session.attachment.kind === 'plugin') {
    // The assignment that a later renewal must answer with: the same booked device.
    const { assignment } = await inspectPluginAttachment(
      params.host.env,
      session.binding,
      session.attachment,
      candidate.platform,
    );
    const staged = readCloudConnection(location);
    if (staged?.generation !== record.generation)
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
    writeCloudConnection(location, { ...staged, assignment });
  }
  writeRemoteConnectionState({ stateDir: location.stateDir, state: candidate });
  return await bindOwnedCloudAttachment({
    host: params.host,
    flags: params.flags,
    location,
    session: session.binding,
  });
}

/**
 * Ends the lease an uncommitted generation holds: the proxy-front grant, by its granted or
 * proposed id, or the attachment daemon. Throws when the release is not confirmed.
 */
async function releaseLease(
  params: ConnectionCommandParams,
  location: ConnectionLocation,
  abandoned?: AbortSignal,
): Promise<void> {
  const record = readCloudConnectionQuietly(location);
  const state = readRemoteConnectionState(location);
  await releaseUncommittedLease(params.client, location, state, record);
  // A caller that has left the lock gets no late local cleanup.
  if (abandoned?.aborted) return;
  const transport = state?.cloudSession?.transport;
  if (record && transport === 'plugin') {
    await stopHostedPluginDaemon(location, record.generation, params.host);
  }
}

async function observeBoundGuest(
  params: ConnectionCommandParams,
  bound: BoundCloudAttachment,
  state: RemoteConnectionState,
  budget: ConnectBudget,
  timings: ConnectTimings,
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
    const acquired = await timings.measure('lease', () =>
      acquireReadinessLease(client, bound, state, platform, budget, {
        onRefusedGrant: options.onGranted,
      }),
    );
    nextState = acquired.state;
    leasedId = acquired.flags.udid ?? acquired.flags.serial;
    options.onGranted?.(nextState);
  }
  writeConnectProgress('checking device', budget);
  const target = await timings.measure('probe', () =>
    observeHostedGuest(client, {
      platform,
      budget,
      scope: probeScope(bound, nextState, leased),
      // A lease names its device; the issuer binds the lease to it.
      ...(leased ? { leasedId } : { expectedId: options.expectedId }),
    }),
  );
  return { state: nextState, target, device: grantedDevice(nextState, target) };
}

/**
 * The device the session was granted: the one a proxy or backend lease names in `lease.device`,
 * otherwise the name and OS that the device list reported for the attached device.
 */
function grantedDevice(
  state: RemoteConnectionState,
  target: ProbedTarget,
): CloudReceiptDevice | undefined {
  const leased = grantedLeaseDevice(state);
  return leased
    ? cloudReceiptDevice(leased)
    : cloudReceiptDevice({ model: target.name, osVersion: target.osVersion });
}

/** Takes or renews the lease within the budget: allocation and heartbeat stop with it. */
async function acquireReadinessLease(
  client: AgentDeviceClient,
  bound: BoundCloudAttachment,
  savedState: RemoteConnectionState,
  platform: 'ios' | 'android',
  budget: ConnectBudget,
  options: { onRefusedGrant?: (state: RemoteConnectionState) => void } = {},
): Promise<{ state: RemoteConnectionState; flags: CliFlags }> {
  const flags: CliFlags = { ...bound.flags, session: savedState.session, platform };
  // As in command dispatch: a saved lease that the generation no longer names is not renewed.
  const state = reconcileHostedLease(savedState, flags, bound.hostedLease?.id);
  // `--device` and `--os` choose the model of a new lease; a granted lease names its device.
  if (state.leaseId) Object.assign(flags, { device: undefined, osVersion: undefined });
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
    // A refused grant whose release is unconfirmed is saved like a grant, so the cleanup that
    // follows releases that lease by its own id and scope, not the proposed one.
    const refused = refusedGrantOf(error);
    if (refused) options.onRefusedGrant?.(refused);
    const stop = budget.stopError('lease', error);
    // A stop keeps the outcome of the rollback release that it interrupted.
    const leaseRollback = error instanceof AppError ? error.details?.leaseRollback : undefined;
    if (stop && leaseRollback !== undefined) stop.details = { ...stop.details, leaseRollback };
    if (stop) throw stop;
    if (error instanceof AppError) error.details = { ...error.details, stage: 'lease' };
    throw error;
  }
}

/**
 * The lease and device calls of the readiness lease end when the connect budget ends. A rollback
 * release also has its own short cap, from the shared acquisition, so the cleanup starts in time.
 */
function withSignal(client: AgentDeviceClient, signal: AbortSignal): AgentDeviceClient {
  return {
    ...client,
    devices: { ...client.devices, list: (options) => client.devices.list({ ...options, signal }) },
    leases: {
      ...client.leases,
      allocate: (options) => client.leases.allocate({ ...options, signal }),
      heartbeat: (options) => client.leases.heartbeat({ ...options, signal }),
      release: (options) =>
        client.leases.release({
          ...options,
          signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal,
        }),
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
    state.cloudSession ? { token: bound.token, cloudSession: state.cloudSession } : undefined,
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
    target: state.target,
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
  options: {
    writeRevalidated: WriteRevalidated;
    access: HostedCloudAccess;
    timings: ConnectTimings;
  },
): Promise<boolean> {
  const { location, state, record } = connection;
  const { timings } = options;
  const binding = state?.cloudSession;
  if (!state || !binding || !record)
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  requireConnectionTarget(params.flags, state.target);
  // An elapsed booking can no longer be renewed or verified.
  if (Date.parse(binding.deadlineAt) <= Date.now()) throw cloudSessionEnded();
  budget.limitTo(budget.elapsedMs() + Math.max(0, Date.parse(binding.deadlineAt) - Date.now()));
  const renewal = { location, state, binding, access: options.access, params, budget, timings };
  const plugin = binding.transport === 'plugin';
  let renewed = plugin && (await settlePluginAttachment(renewal));
  const observe = async () => {
    const bound = await timings.measure('attach', () =>
      bindOwnedCloudAttachment({
        host: params.host,
        flags: params.flags,
        location,
        session: binding,
      }),
    );
    return await observeBoundGuest(params, bound, state, budget, timings, {
      expectedId: record.target?.id,
    });
  };
  let observed: Awaited<ReturnType<typeof observe>>;
  try {
    observed = await observe();
  } catch (error) {
    // At most one renewal per connect, and only on the typed rejection of the scoped credential.
    if (renewed || !plugin || !isTokenRejection(error)) throw error;
    await timings.measure('renewal', () => renewPluginAttachment(renewal));
    renewed = true;
    observed = await observe();
  }
  // A renewal fence stays in place on a changed device: no command reaches it.
  if (record.target?.id !== undefined && observed.target.id !== record.target.id) {
    throw new AppError('COMMAND_FAILED', 'The hosted device changed after connect.', {
      reason: HOSTED_READINESS_REASONS.targetMismatch.reason,
      stage: 'probe',
    });
  }
  budget.assertOpen('publish');
  if (plugin) clearRefreshFence(location, binding.generation);
  if (observed.state.leaseId !== state.leaseId) {
    writeRemoteConnectionState({ stateDir: location.stateDir, state: observed.state });
  }
  return await options.writeRevalidated(params, observed.state, {
    elapsedMs: budget.connectElapsedMs(),
    ...(observed.device ? { device: observed.device } : {}),
    timings: timings.entries(),
  });
}

type PluginRenewal = {
  location: ConnectionLocation;
  state: RemoteConnectionState;
  binding: CloudSessionBinding;
  access: HostedCloudAccess;
  params: ConnectionCommandParams;
  budget: ConnectBudget;
  timings: ConnectTimings;
};

function isTokenRejection(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === CLOUD_ATTACHMENT_REASONS.tokenRejected.reason
  );
}

/** The current record of the renewal's generation, read fresh under the connection lock. */
function readRenewalRecord({ location, binding }: PluginRenewal): CloudConnectionRecord {
  const record = readCloudConnection(location);
  if (record?.generation !== binding.generation || binding.plugin === undefined)
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  return record;
}

/**
 * Brings the plugin attachment to a usable revision before the readiness check, and returns
 * whether it renewed. A credential that expired before the booking deadline is renewed. After an
 * interrupted renewal, a saved replacement that is still valid is verified under the fence; an
 * expired one, or a renewal interrupted before its replacement was saved, is renewed again.
 */
async function settlePluginAttachment(renewal: PluginRenewal): Promise<boolean> {
  const { location, binding } = renewal;
  const record = readRenewalRecord(renewal);
  const saved = readSavedCloudAttachment(location, binding);
  const expired =
    saved.attachment.kind === 'plugin' && Date.parse(saved.attachment.expiresAt) <= Date.now();
  const marker = record.attachmentRefresh;
  const replaced = marker !== undefined && (saved.revision ?? 1) >= marker.revision;
  if (!expired && (!marker || replaced)) {
    if (marker && !marker.issued)
      writeCloudConnection(location, {
        ...record,
        attachmentRefresh: { revision: marker.revision, issued: true },
      });
    return false;
  }
  await renewal.timings.measure('renewal', () => renewPluginAttachment(renewal));
  return true;
}

/**
 * Renews the scoped credential of a plugin attachment by booking id, under the connection lock.
 * The fence blocks every command first and the generation's daemon stops, so no request uses the
 * old credential once the service rotates it. The fence stays until the readiness check verifies
 * the device on the new revision. After issuance the old credential is never trusted again.
 */
async function renewPluginAttachment(renewal: PluginRenewal): Promise<void> {
  const { location, state, binding, access, params, budget } = renewal;
  const platform = state.platform;
  const record = readRenewalRecord(renewal);
  if (binding.plugin === undefined || (platform !== 'ios' && platform !== 'android'))
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  const revision = (readSavedCloudAttachment(location, binding).revision ?? 1) + 1;
  writeCloudConnection(location, { ...record, attachmentRefresh: { revision } });
  await stopHostedPluginDaemon(location, record.generation, params.host);
  const attachment = await reattachCloudSession(
    access,
    {
      id: binding.id,
      platform,
      plugin: binding.plugin,
      deadlineAt: binding.deadlineAt,
    },
    budget.signal,
  ).catch((error: unknown) => {
    throw budget.stopError('renewal', error) ?? error;
  });
  // A renewal never moves the session to another device. The fence stays on a changed assignment.
  const { assignment } = await inspectPluginAttachment(
    params.host.env,
    binding,
    attachment,
    platform,
  );
  if (record.assignment === undefined || assignment !== record.assignment) {
    throw new AppError('COMMAND_FAILED', 'The renewed attachment names a different device.', {
      reason: HOSTED_READINESS_REASONS.targetMismatch.reason,
      stage: 'renewal',
      hint: 'Run agent-device disconnect in this session, then connect again.',
    });
  }
  budget.assertOpen('renewal');
  replacePluginAttachment(location, record.generation, attachment, revision);
  writeCloudConnection(location, { ...record, attachmentRefresh: { revision, issued: true } });
}

async function inspectPluginAttachment(
  env: NodeJS.ProcessEnv,
  binding: CloudSessionBinding,
  attachment: PluginCloudAttachment,
  platform: RemoteConnectionState['platform'],
) {
  const input =
    platform === 'ios' || platform === 'android'
      ? attachmentInput(attachment, { ...binding, platform })
      : undefined;
  if (!input) throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  return await inspectHostedAttachment(attachment.plugin, input, env);
}

/** Lifts the renewal fence once the readiness check verified the device on the new revision. */
function clearRefreshFence(location: ConnectionLocation, generation: string): void {
  const record = readCloudConnection(location);
  if (record?.generation !== generation || !record.attachmentRefresh) return;
  const { attachmentRefresh: _verified, ...rest } = record;
  writeCloudConnection(location, rest);
}
