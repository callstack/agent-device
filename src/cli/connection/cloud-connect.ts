import {
  CloudStopRefused,
  type CloudCharge,
  type CloudSessionObservation,
} from './cloud-session-charge.ts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import {
  observeRemoteConnectionState,
  readRemoteConnectionState,
  removeRemoteConnectionState,
  writeRemoteConnectionState,
  type CloudSessionBinding,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { lstatIfPresent } from '@agent-device/host-kit/file';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  createCloudSession,
  endCloudSession,
  settleCloudCharge,
  lookupCloudSession,
  postCloudReadinessReceipt,
  postCloudReceipt,
  RECEIPT_TIMEOUT_MS,
  type CloudSessionRequest,
  type CreatedCloudSession,
} from './cloud-session-api.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import type { CloudReceiptDevice } from './cloud-session-labels.ts';
import type { ReceiptTiming } from './connect-timings.ts';
import { ReadyTarget, type ConnectBudget } from './hosted-readiness.ts';
import {
  assertCloudRecordSession,
  isUnfinishedConnect,
  cloudAttachmentPath,
  samePairedBooking,
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_DROP_CREDENTIAL_HINT,
  CLOUD_CONNECTION_FORGET_HINT,
  CLOUD_CONNECTION_REASONS,
  admitCloudConnectionFilesForForget,
  prepareCloudConnection,
  prepareReleasedCloudConnection,
  readCloudConnection,
  refuseContendedConnection,
  readProxyFrontAttachment,
  removeCloudAttachment,
  tryWithConnectionLock,
  watchPendingConnect,
  takePendingConnect,
  removeCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from './cloud-connection-record.ts';
import {
  hasHostedPluginDaemonRegistration,
  hostedPluginDaemonDir,
  stopHostedPluginDaemon,
} from './cloud-plugin-attachment.ts';
import { cloudApiKeyRequired } from './cloud-catalog-access.ts';
import { isLegacyCloudProfile } from './active-connection.ts';
import { releaseProxyFrontConnectionLease } from '../commands/connection-lease-transaction.ts';
import {
  HOSTED_LEASE_RELEASE_TIMEOUT_MS,
  recognizedReleaseFailure,
} from '../commands/hosted-lease-target.ts';
import {
  admitHostedCaller,
  assertCloudConnectionCaller,
  hostedCloudAccountBinding,
  matchesHostedCloudAccount,
  readCloudCaller,
  resolveHostedCloudAccess,
  type HostedCloudAccess,
} from './cloud-access.ts';
import { removeGeneratedRemoteConfigIfUnused } from './generated-config.ts';
import { stopMetroCleanup } from '../commands/connection-metro-runtime.ts';

type GenerationPhase = 'absent' | CloudConnectionRecord['phase'];
type GenerationEvent = 'reserve' | 'commit' | 'close';

/**
 * The record writes of one hosted generation in `connect` (ADR 0040), beside the code that
 * performs them. A generation is never resumed: a stop or crash closes it. Disconnect and expiry
 * belong to the teardown owner.
 */
const GENERATION_TRANSITIONS = {
  absent: { reserve: 'pending' },
  pending: { commit: 'committed', close: 'closing' },
  committed: {},
  closing: {},
} as const satisfies Record<
  GenerationPhase,
  Partial<Record<GenerationEvent, CloudConnectionRecord['phase']>>
>;

function writeGeneration(
  location: ConnectionLocation,
  from: GenerationPhase,
  event: GenerationEvent,
  next: CloudConnectionRecord,
): CloudConnectionRecord {
  const row: Partial<Record<GenerationEvent, CloudConnectionRecord['phase']>> =
    GENERATION_TRANSITIONS[from];
  if (row[event] !== next.phase) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  writeCloudConnection(location, next);
  return next;
}

export type OpenedHostedGeneration = {
  record: CloudConnectionRecord;
  session: CreatedCloudSession & { binding: CloudSessionBinding };
};

/** Reserves the booking before its first POST. Only its owner can publish or roll it back. */
export function reserveHostedGeneration(
  location: ConnectionLocation,
  request: CloudSessionRequest,
  access: HostedCloudAccess,
  budget: ConnectBudget,
) {
  removeCloudAttachment(location);
  const record = {
    ...prepareCloudConnection(location.session, request, access.cloudBaseUrl, null),
    accountBinding: hostedCloudAccountBinding(access),
  };
  const finish = watchPendingConnect(location, record.generation, budget.cancel);
  try {
    writeGeneration(location, 'absent', 'reserve', record);
    return { record, finish };
  } catch (error) {
    finish();
    throw error;
  }
}

/** Keeps an interrupted generation fenced until its broker and lease releases are confirmed. */
export function markUncommittedClosing(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  createSettled?: true,
): CloudConnectionRecord {
  return writeGeneration(location, 'pending', 'close', {
    ...record,
    createSettled,
    phase: 'closing',
    rollback: true,
  });
}

export async function openHostedGeneration(options: {
  location: ConnectionLocation;
  request: CloudSessionRequest;
  access: HostedCloudAccess;
  budget: ConnectBudget;
  record: CloudConnectionRecord;
}): Promise<OpenedHostedGeneration> {
  const { location, request, access, budget, record } = options;
  const session = await createCloudSession(access, request, cloudAttempt(location, record), budget);
  record.deadlineAt = session.binding.deadlineAt;
  writeCloudConnection(location, record);
  // No wait outlives the hosted session itself.
  budget.limitTo(budget.elapsedMs() + Math.max(0, Date.parse(record.deadlineAt) - Date.now()));
  const binding = { ...session.binding, generation: record.generation };
  return { record, session: { ...session, binding } };
}

/**
 * Publishes the generation once its device answered: the connection state, then the record, which
 * every other command admits from, with the readiness observation for the receipt: the device and
 * the client stage timings, which every later delivery sends unchanged.
 */
export function commitHostedGeneration(
  location: ConnectionLocation,
  ready: ReadyTarget,
  state: RemoteConnectionState,
  observation?: { device?: CloudReceiptDevice; timings?: ReceiptTiming[] },
): void {
  const { device, timings } = observation ?? {};
  const record = readCloudConnection(location);
  const binding = state.cloudSession;
  if (
    !ReadyTarget.isMinted(ready) ||
    record?.phase !== 'pending' ||
    record.generation !== ready.generation ||
    ready.sessionId !== record.id ||
    binding?.generation !== ready.generation ||
    binding.id !== ready.sessionId ||
    state.leaseId !== ready.leaseId
  ) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  writeRemoteConnectionState({ stateDir: location.stateDir, state });
  writeGeneration(location, 'pending', 'commit', {
    ...record,
    phase: 'committed',
    ...(ready.target.id
      ? { target: { platform: ready.target.platform, id: ready.target.id } }
      : {}),
    receipt: observation && {
      elapsedMs: ready.elapsedMs,
      ...(device ? { device } : {}),
      ...(timings?.length ? { timings } : {}),
    },
  });
}

/**
 * Best-effort cleanup of a generation that did not commit, after a stop, a failure, or a crash
 * found by the next connect. The lease release and the broker session end settle independently.
 * Returns `released` only when both are confirmed, or the first failure. It removes no files: the
 * caller, which holds the lock, forgets the generation. The lease TTL and session deadline bound
 * what remains. Once `abandoned` fires, the caller has left the lock: a late result is dropped.
 */
export async function closeHostedGeneration(
  location: ConnectionLocation,
  access: HostedCloudAccess,
  releaseLease: (record: CloudConnectionRecord) => Promise<void>,
  abandoned: AbortSignal,
  evidence?: HostedCleanupEvidence,
): Promise<HostedGenerationClose> {
  const saved = readCloudConnectionQuietly(location);
  if (!saved || saved.phase === 'committed') return { kind: 'released' };
  if (saved.accountBinding === undefined && !saved.brokerReleased && !evidence) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.allocationUnconfirmed.reason);
  }
  const record = saved.phase === 'pending' ? markUncommittedClosing(location, saved) : saved;
  const [lease, broker] = await Promise.allSettled([
    releaseLease(record),
    // A confirmed end is saved at once, so a later absence of that booking counts as released.
    record.brokerReleased
      ? Promise.resolve(undefined)
      : endBrokerSession(location, access, record, abandoned, evidence).then((ended) => {
          // The caller has left the lock: a late confirmation is logged below, never saved.
          if (abandoned.aborted) return ended;
          const current = readCloudConnectionQuietly(location);
          if (current?.generation === record.generation) {
            persistBrokerRelease(location, record, ended?.charge);
          }
          return ended;
        }),
  ]);
  if (abandoned.aborted) logLateClose(location, lease, broker);
  if (broker.status !== 'fulfilled') return { kind: 'unconfirmed', cause: broker.reason };
  if (lease.status !== 'fulfilled') return { kind: 'unconfirmed', cause: lease.reason };
  return { kind: 'released', charge: broker.value?.charge ?? record.charge };
}

/** How the cleanup of an uncommitted generation ended, with the first failure when unconfirmed. */
export type HostedGenerationClose =
  | { kind: 'released'; charge?: CloudCharge }
  | { kind: 'unconfirmed'; cause?: unknown };

const CLEANUP_REASONS: ReadonlySet<string> = new Set(
  [CLOUD_CONNECTION_REASONS, CLOUD_SESSION_API_REASONS].flatMap((table) =>
    Object.values(table).map(({ reason }) => reason),
  ),
);

/**
 * The parts of a cleanup failure that are safe to report: a known error code, a cleanup or lease
 * reason, and an HTTP status. A front or broker can echo a credential in any text it sends, so
 * nothing else is kept.
 */
export function cleanupFailureCodes(error: unknown): ReturnType<typeof recognizedReleaseFailure> {
  return recognizedReleaseFailure(error, CLEANUP_REASONS);
}

/** A cleanup that settled after its caller gave up: its outcome, success or failure, is only logged. */
function logLateClose(
  location: ConnectionLocation,
  lease: PromiseSettledResult<unknown>,
  broker: PromiseSettledResult<unknown>,
): void {
  const outcome = (result: PromiseSettledResult<unknown>) =>
    result.status === 'fulfilled'
      ? { outcome: 'released' }
      : { outcome: 'failed', ...cleanupFailureCodes(result.reason) };
  emitDiagnostic({
    level: lease.status === 'fulfilled' && broker.status === 'fulfilled' ? 'info' : 'warn',
    phase: 'hosted_close_late_result',
    data: { session: location.session, lease: outcome(lease), broker: outcome(broker) },
  });
}

const UNBOUND_RELEASED_HINT = `The hosted session has ended, but its record names no account, so no credential can release what it left. Run agent-device disconnect --forget --session <name>, naming default if you connected without --session, then connect again. ${CLOUD_CONNECTION_DROP_CREDENTIAL_HINT}`;

/**
 * Refuses to look up an uncommitted generation with another origin or account: its recovery key
 * means nothing there, so an absent session would prove nothing. After a confirmed cloud end no
 * lookup proves the owner, so only a record that names its account lets that account release the
 * lease; an unbound one is left to `disconnect --forget`.
 */
function assertUncommittedGenerationAccess(
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): void {
  if (record.brokerReleased && record.accountBinding === undefined) {
    throw new AppError('COMMAND_FAILED', 'The cloud connection cannot serve this command.', {
      reason: CLOUD_CONNECTION_REASONS.credentialMismatch.reason,
      hint: UNBOUND_RELEASED_HINT,
    });
  }
  assertCloudConnectionCaller(record, access);
}

function hasAttachmentEntry(location: ConnectionLocation): boolean {
  try {
    return lstatIfPresent(cloudAttachmentPath(location)) !== undefined;
  } catch {
    return true;
  }
}

function isEmptyPendingReservation(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  stateAbsent: boolean,
  host: HostEnvironment,
): boolean {
  const uncommitted =
    record.phase === 'pending' || (record.phase === 'closing' && record.rollback === true);
  return (
    uncommitted &&
    !record.brokerReleased &&
    record.id === undefined &&
    record.hostedLeaseId === undefined &&
    record.deadlineAt === undefined &&
    record.assignment === undefined &&
    record.attachmentRefresh === undefined &&
    record.target === undefined &&
    record.receipt === undefined &&
    stateAbsent &&
    !hasAttachmentEntry(location) &&
    !hasHostedPluginDaemonRegistration(location, record.generation, host)
  );
}

/** Verifies pairing and broker ownership before unfinished teardown; clears empty reservations on `not_found`. */
export async function verifyUncommittedGenerationCleanup(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
  host: HostEnvironment,
): Promise<{ kind: 'close'; proven?: CloudSessionObservation } | { kind: 'clear-reservation' }> {
  assertUncommittedGenerationAccess(record, access);
  const observedState = observeRemoteConnectionState(location);
  const state = observedState.kind === 'valid' ? observedState.state : null;
  cloudBindingForTeardown(location, state, record);
  if (record.phase === 'pending') takePendingConnect(location, record.generation);
  if (record.accountBinding !== undefined || record.brokerReleased) return { kind: 'close' };
  const found = await lookupCloudSession(access, record.generation).catch((error: unknown) => {
    if (error instanceof CloudStopRefused) throw error;
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.allocationUnconfirmed.reason);
  });
  if (
    !found &&
    isEmptyPendingReservation(location, record, observedState.kind === 'absent', host)
  ) {
    return { kind: 'clear-reservation' };
  }
  if (!found || (record.id !== undefined && record.id !== found.id)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.allocationUnconfirmed.reason);
  }
  record.accountBinding = hostedCloudAccountBinding(access);
  record.id = found.id;
  writeCloudConnection(location, record);
  return { kind: 'close', proven: found };
}

/**
 * Removes what an uncommitted generation left locally. The caller holds the connection lock; a
 * newer generation's files are never touched.
 */
export function forgetUncommittedGeneration(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
): void {
  if (readCloudConnectionQuietly(location)?.generation !== record.generation) return;
  removeCloudAttachment(location);
  removeCloudState(location, readRemoteConnectionState(location), record);
  removeCloudConnection(location);
}

export type HostedCleanupEvidence = CloudSessionObservation;

/** Ends the session by its id, or finds it by the generation key first. Returns the confirmed end. */
async function endBrokerSession(
  location: ConnectionLocation,
  access: HostedCloudAccess,
  record: CloudConnectionRecord,
  abandoned: AbortSignal,
  evidence?: HostedCleanupEvidence,
): Promise<CloudSessionObservation | undefined> {
  if (evidence) return await endCloudSession(access, evidence);
  if (record.id) return await endCloudSession(access, { id: record.id, phase: 'active' });
  const found = await lookupRecordedAllocation(access, record);
  abandoned.throwIfAborted();
  if (!found) return undefined;
  rememberAllocation(location, record, access, found.id);
  return await endCloudSession(access, found);
}

function rememberAllocation(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
  id: string,
): void {
  record.accountBinding ??= hostedCloudAccountBinding(access);
  record.id = id;
  if (record.rollback || record.phase === 'pending') writeCloudConnection(location, record);
}

function sameHostedAccount(record: CloudConnectionRecord, access: HostedCloudAccess): boolean {
  return (
    record.accountBinding !== undefined && matchesHostedCloudAccount(access, record.accountBinding)
  );
}

async function lookupRecordedAllocation(
  access: HostedCloudAccess,
  record: Pick<CloudConnectionRecord, 'generation' | 'id' | 'accountBinding' | 'createSettled'>,
) {
  // A canonical not_found is conclusive only if no POST can still reach the broker.
  if (record.createSettled && record.accountBinding && !record.id) {
    return await lookupCloudSession(access, record.generation);
  }
  const found = await lookupCloudSession(access, record.generation).catch((error: unknown) => {
    if (
      error instanceof CloudStopRefused ||
      (record.accountBinding !== undefined &&
        !(error instanceof AppError && error.details?.status === 404))
    ) {
      throw error;
    }
    return undefined;
  });
  if (!found || (record.id !== undefined && record.id !== found.id)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.allocationUnconfirmed.reason);
  }
  return found;
}

function cloudAttempt(location: ConnectionLocation, record: CloudConnectionRecord) {
  // Keep this evidence in memory until closing. A crash during a POST leaves no proof on disk.
  record.createSettled = true;
  const clearSettlement = () => {
    delete record.createSettled;
  };
  return {
    key: record.generation,
    sessionName: location.session,
    observeUncertainPost: clearSettlement,
    observeId: (id: string) => {
      clearSettlement();
      if (record.id === id) return;
      if (record.id) throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.idChanged.reason);
      record.id = id;
      writeCloudConnection(location, record);
    },
  };
}

function markCloudConnectionClosing(
  location: ConnectionLocation,
  record: CloudConnectionRecord | null,
  unfinished: boolean,
): void {
  if (!record) return;
  // The marker keeps an unfinished connect apart from a committed disconnect that a stop interrupted.
  if (unfinished) record.rollback = true;
  record.phase = 'closing';
  writeCloudConnection(location, record);
}

export type CloudConnectionRelease = {
  charge?: CloudCharge;
  cloudSessionId?: string;
  /** Set when a proxy front did not confirm its lease release. Its lease ends by TTL instead. */
  leaseReleaseError?: string;
};

/**
 * Releases the proxy-front lease of an uncommitted generation by its granted or proposed id. Connect
 * cleanup and disconnect share this rule: only a confirmed release or the lease's absence ends it,
 * and anything else throws. A scope or authorization refusal confirms neither.
 */
export async function releaseUncommittedLease(
  client: AgentDeviceClient,
  location: ConnectionLocation,
  state: RemoteConnectionState | null,
  record: CloudConnectionRecord,
  abandoned?: AbortSignal,
): Promise<void> {
  if (record.leaseReleased) return;
  const leaseId = state?.leaseId ?? record.hostedLeaseId;
  if (!leaseId || state?.cloudSession?.transport === 'plugin') return;
  const proxyFront = readProxyFrontAttachment(location);
  if (!proxyFront || !state?.cloudSession) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.rollbackFailed.reason);
  }
  const release = await releaseProxyFrontConnectionLease(
    client,
    { ...state, leaseId },
    proxyFront,
    HOSTED_LEASE_RELEASE_TIMEOUT_MS,
  );
  if (!release.released && !release.absent) {
    throw new AppError('COMMAND_FAILED', 'The proxy front did not confirm the lease release.');
  }
  if (abandoned?.aborted) return;
  if (readCloudConnection(location)?.generation !== record.generation) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  record.leaseReleased = true;
  writeCloudConnection(location, record);
}

/** Disconnect keeps the fence of an unfinished connect until its lease release is confirmed. */
async function confirmUncommittedLeaseRelease(
  client: AgentDeviceClient,
  location: ConnectionLocation,
  state: RemoteConnectionState | null,
  record: CloudConnectionRecord,
): Promise<void> {
  try {
    await releaseUncommittedLease(client, location, state, record);
  } catch (error) {
    throw unconfirmedRollback(error);
  }
}

function unconfirmedRollback(failure: unknown): AppError {
  const codes = cleanupFailureCodes(failure);
  return new AppError(
    'COMMAND_FAILED',
    'Could not confirm that the lease an earlier connect left has ended.',
    {
      reason: CLOUD_CONNECTION_REASONS.rollbackFailed.reason,
      ...(codes.reason ? { releaseReason: codes.reason } : {}),
      cleanup: 'unconfirmed',
      hint: `Run agent-device disconnect --session <name> again to retry the lease release. ${CLOUD_CONNECTION_FORGET_HINT}`,
    },
  );
}

/** Returns the release failure to report, if any. A front without state has no lease id to release. */
async function releaseProxyFrontTeardownLease(
  client: AgentDeviceClient,
  location: ConnectionLocation,
  state: RemoteConnectionState | null,
): Promise<string | undefined> {
  const proxyFront = readProxyFrontAttachment(location);
  if (!proxyFront) return undefined;
  if (!state) {
    emitDiagnostic({
      level: 'warn',
      phase: 'proxy_front_attachment_without_state',
      data: { session: location.session },
    });
    return undefined;
  }
  try {
    const release = await releaseProxyFrontConnectionLease(client, state, proxyFront);
    return state.leaseId && !release.released && !release.absent
      ? 'the proxy front did not confirm the lease release'
      : undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

export function readCloudConnectionQuietly(
  location: ConnectionLocation,
): CloudConnectionRecord | null {
  try {
    return readCloudConnection(location);
  } catch {
    return null;
  }
}

/**
 * Sends the committed readiness observation once, within its short cap. An accepted or
 * definitively rejected receipt leaves the record; any other answer keeps it for later activity.
 * It never changes a command outcome.
 */
async function sendHostedReceipt(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): Promise<void> {
  if (record.phase !== 'committed' || !record.receipt || !record.id) return;
  const outcome = await postCloudReadinessReceipt(
    access,
    record.id,
    record.generation,
    record.receipt,
  );
  if (outcome === 'unconfirmed') return;
  const forget = () => {
    const current = readCloudConnectionQuietly(location);
    if (current?.generation !== record.generation || !current.receipt) return;
    const { receipt: _receipt, ...rest } = current;
    writeCloudConnection(location, rest);
  };
  await tryWithConnectionLock(location, forget);
}

export function cloudReceiptsEnabled(host: HostEnvironment) {
  return host.env.AGENT_DEVICE_NO_CLOUD_RECEIPTS !== '1';
}

/** Sends the receipt within the exit cap. It never fails the caller. */
export async function sendReceiptWithin(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): Promise<void> {
  await settleWithin(() => sendHostedReceipt(location, record, access), RECEIPT_TIMEOUT_MS).catch(
    () => undefined,
  );
}

/** Retry readiness on activity, or report a build once for the exact booking it used. */
export async function sendSavedSessionReceipt(
  location: ConnectionLocation,
  host: HostEnvironment,
  build?: { binding: CloudSessionBinding; receipt: import('./build-receipt.ts').CloudBuildReceipt },
): Promise<void> {
  if (!cloudReceiptsEnabled(host)) return;
  const record = readCloudConnectionQuietly(location);
  if (record?.phase !== 'committed' || !record.id) return;
  const { id, generation, origin } = record;
  if (
    build
      ? build.binding.id !== id ||
        build.binding.generation !== generation ||
        build.binding.baseUrl !== origin
      : !record.receipt
  )
    return;
  const signal = AbortSignal.timeout(RECEIPT_TIMEOUT_MS);
  const send = async () => {
    const access = await resolveHostedCloudAccess({
      env: host.env,
      stateDir: location.stateDir,
      interactive: false,
      savedOrigin: record.origin,
    });
    if (signal.aborted || !sameHostedAccount(record, access)) return;
    if (build)
      await postCloudReceipt(access, id, generation, 'build-receipts', build.receipt, signal);
    else await sendHostedReceipt(location, record, access);
  };
  await settleWithin(send, RECEIPT_TIMEOUT_MS).catch(() => undefined);
}

/** Pins disconnect to one generation before it waits. Only the owning caller can interrupt it. */
export function claimCloudDisconnect(
  location: ConnectionLocation,
  claimed: RemoteConnectionState | null,
  env: HostEnvironment['env'],
  named: boolean,
  selectedGeneration?: string,
) {
  const observed = readCloudConnection(location);
  if (selectedGeneration && observed && observed.generation !== selectedGeneration) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  const generation =
    selectedGeneration ?? claimed?.cloudSession?.generation ?? observed?.generation;
  if (!named || observed?.phase !== 'pending' || !observed.accountBinding) {
    return {
      generation,
      onContention: () => refuseContendedConnection(location, 'disconnect', claimed),
    };
  }
  let requested = false;
  return {
    generation,
    onContention() {
      if (requested) return;
      if (claimed && !samePairedBooking(claimed.cloudSession, observed)) {
        throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
      }
      const caller = readCloudCaller(location.stateDir, env, observed.origin);
      if (!caller) throw cloudApiKeyRequired();
      assertCloudConnectionCaller(observed, caller);
      takePendingConnect(location, observed.generation);
      requested = true;
    },
  };
}

export async function releaseCloudConnection(options: {
  waitForCharge?: boolean;
  client: AgentDeviceClient;
  location: ConnectionLocation;
  state: RemoteConnectionState | null;
  record: CloudConnectionRecord | null;
  host: HostEnvironment;
}): Promise<CloudConnectionRelease> {
  const { client, location, record, host } = options;
  const binding = cloudBindingForTeardown(location, options.state, record);
  const state = binding ? options.state : null;
  const release = await endVerifiedBrokerSession(
    { location, record, host, binding },
    options.waitForCharge,
  );
  // A failed or unfinished connect keeps its fence and credential until its lease release is
  // confirmed, as connect rollback requires. The broker end is confirmed once this point is reached.
  const uncommitted = record !== null && isUnfinishedConnect(state, record);
  markCloudConnectionClosing(location, record, uncommitted);
  if (uncommitted) await confirmUncommittedLeaseRelease(client, location, state, record);
  // The lease release needs the attachment token. If it fails, the front ends the lease by TTL.
  const leaseReleaseError = uncommitted
    ? undefined
    : await releaseProxyFrontTeardownLease(client, location, state);
  removeCloudAttachment(location);
  const daemonGeneration =
    binding?.transport === 'agent-device-daemon' ? undefined : (record ?? binding)?.generation;
  await stopHostedPluginDaemon(location, daemonGeneration, host);
  await stopMetroCleanup(state?.metro);
  removeCloudState(location, state, record);
  return {
    cloudSessionId: release?.id ?? record?.id,
    charge: release?.charge ?? record?.charge,
    leaseReleaseError,
  };
}

async function endVerifiedBrokerSession(
  options: Parameters<typeof verifyBrokerRelease>[0],
  waitForCharge = false,
) {
  const { location, record, binding } = options;
  const brokerRelease = await verifyBrokerRelease(options);
  if (record?.phase === 'pending') takePendingConnect(location, record.generation);
  // The broker takes a first receipt only while the session runs: one capped attempt before end.
  if (brokerRelease && record && cloudReceiptsEnabled(options.host))
    await sendReceiptWithin(location, record, brokerRelease.access);
  const release = await releaseBrokerSession(brokerRelease, waitForCharge);
  if (release) {
    // A proof written from the state alone records the account that confirmed the release.
    const proofRecord =
      record ??
      (binding &&
        brokerRelease && {
          ...prepareReleasedCloudConnection(location, binding),
          accountBinding: hostedCloudAccountBinding(brokerRelease.access),
        });
    if (proofRecord) persistBrokerRelease(location, proofRecord, release.charge);
    // The confirmed end is saved before billing reads, so a failed read never repeats the stop.
    if (waitForCharge && brokerRelease && release.charge?.status === 'pending') {
      release.charge = (await settleCloudCharge(brokerRelease.access, release)).charge;
      // A resolved charge is saved on the proof before local cleanup, so a retry reports it.
      if (proofRecord && release.charge && release.charge.status !== 'pending') {
        persistBrokerRelease(location, proofRecord, release.charge);
      }
    }
  }
  return release;
}

function persistBrokerRelease(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  charge?: CloudCharge,
): void {
  record.brokerReleased = true;
  // A retried disconnect skips the broker, so it reports the receipt saved with the proof.
  if (charge) record.charge = charge;
  // Keep proof of the release even if the subsequent closing transition fails.
  try {
    writeCloudConnection(location, record);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'hosted_release_proof_write_retry',
      data: { error: errorMessage(error) },
    });
    try {
      writeCloudConnection(location, record);
    } catch (retryError) {
      throw new AppError(
        'COMMAND_FAILED',
        'Could not save confirmation that the hosted broker ended the session.',
        { hint: CLOUD_CONNECTION_FORGET_HINT, retryWriteError: errorMessage(retryError) },
        error,
      );
    }
  }
}

type VerifiedBrokerRelease = CloudSessionObservation & { access: HostedCloudAccess };

async function verifyBrokerRelease(options: {
  location: ConnectionLocation;
  record: CloudConnectionRecord | null;
  host: HostEnvironment;
  binding?: CloudSessionBinding;
}): Promise<VerifiedBrokerRelease | undefined> {
  const { location, record, host, binding } = options;
  const allocation = record ?? binding;
  if (!allocation) return undefined;
  if (record?.brokerReleased) {
    // The broker already ended the booking, but the local teardown left still uses its saved
    // attachment credentials, so only a caller admitted to use the booking continues.
    admitHostedCaller({ stateDir: location.stateDir, env: host.env, booking: record }, 'use');
    return undefined;
  }
  const origin = 'origin' in allocation ? allocation.origin : allocation.baseUrl;
  // Another identity is refused before live access can refresh or save its credentials. An
  // unbound record still proves its owner through the broker lookup below.
  const caller = readCloudCaller(location.stateDir, host.env, origin);
  if (caller) assertCloudConnectionCaller(record ?? { origin }, caller);
  const access = await resolveHostedCloudAccess({
    env: host.env,
    stateDir: location.stateDir,
    interactive: false,
    savedOrigin: record?.origin ?? binding?.baseUrl,
  }).catch((error: unknown) => {
    if (record || !(error instanceof AppError) || error.code !== 'UNAUTHORIZED') throw error;
    const authHint = error.details?.hint;
    throw new AppError(
      error.code,
      error.message,
      {
        ...error.details,
        hint: authHint
          ? `${authHint} ${CLOUD_CONNECTION_FORGET_HINT}`
          : CLOUD_CONNECTION_FORGET_HINT,
      },
      error,
    );
  });
  if (record) {
    assertCloudConnectionCaller(record, access);
    if (record.id && record.accountBinding !== undefined) {
      return { access, id: record.id, phase: 'active' };
    }
  }
  const found = await lookupRecordedAllocation(access, allocation);
  if (!found) return undefined;
  if (record) rememberAllocation(location, record, access, found.id);
  return { access, ...found };
}

async function releaseBrokerSession(
  target: VerifiedBrokerRelease | undefined,
  waitForCharge: boolean,
) {
  if (!target) return undefined;
  try {
    return await endCloudSession(target.access, target, waitForCharge);
  } catch (error) {
    const failure =
      error instanceof AppError
        ? error
        : new AppError(
            'COMMAND_FAILED',
            'Could not confirm that the hosted broker ended the session.',
            undefined,
            error,
          );
    const retry = failure.details?.hint ?? 'Retry agent-device disconnect.';
    failure.details = { ...failure.details, hint: `${retry} ${CLOUD_CONNECTION_FORGET_HINT}` };
    throw failure;
  }
}

function cloudBindingForTeardown(
  location: ConnectionLocation,
  state: RemoteConnectionState | null,
  record: CloudConnectionRecord | null,
): CloudSessionBinding | undefined {
  if (record) assertCloudRecordSession(location, record);
  if (state && state.session !== location.session) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.sessionMismatch.reason);
  }
  const binding = state?.cloudSession;
  if (binding && record && !samePairedBooking(binding, record)) throw unpairedBooking();
  return binding;
}

/**
 * The saved connection and its record name different bookings, so no credential can be checked
 * against the booking that teardown would end. A local forget, which uses no saved credential,
 * recovers.
 */
function unpairedBooking(): AppError {
  const error = cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  error.details = {
    ...error.details,
    hint: `The saved connection and its record name different bookings. Run agent-device disconnect --forget --session <name> with the same --state-dir as this command, then connect again. ${CLOUD_CONNECTION_DROP_CREDENTIAL_HINT} The rental may continue until its deadline.`,
  };
  return error;
}

const FORGET_TEARDOWN_TIMEOUT_MS = 1000;

export async function forgetCloudConnection(options: {
  client: AgentDeviceClient;
  location: ConnectionLocation;
  state: RemoteConnectionState | null;
  host: HostEnvironment;
}): Promise<{ daemonStateDir?: string } | null> {
  const { client, location, state, host } = options;
  const hasFiles = admitCloudConnectionFilesForForget(location);
  const binding = cloudBindingForTeardown(location, state, null);
  // The record names the booking's identity, else the saved state names its origin. Forget refuses
  // only a credential that verifiably names another identity, so an unreadable, unbound or unpaired
  // booking can still be cleared locally. Its saved credentials serve only the paired record.
  const record = readCloudConnectionQuietly(location);
  const booking = record ?? (binding && { origin: binding.baseUrl });
  const { mayUseSavedCredentials } =
    booking || hasFiles
      ? admitHostedCaller({ stateDir: location.stateDir, env: host.env, booking }, 'clear')
      : { mayUseSavedCredentials: false };
  const usesSavedCredentials =
    mayUseSavedCredentials && record !== null && samePairedBooking(binding, record);
  const hostedState =
    state && (binding || isLegacyCloudProfile(location.stateDir, state.remoteConfigPath))
      ? state
      : null;
  if (!hasFiles && !hostedState) return null;
  const [daemonStateDir] = await Promise.all([
    stopHostedDaemonForForget(location, binding, record, host, usesSavedCredentials),
    binding?.transport === 'agent-device-daemon' && usesSavedCredentials
      ? settleWithin(
          () => releaseProxyFrontTeardownLease(client, location, hostedState),
          FORGET_TEARDOWN_TIMEOUT_MS,
        )
      : undefined,
    settleWithin(() => stopMetroCleanup(hostedState?.metro), FORGET_TEARDOWN_TIMEOUT_MS).catch(
      () => undefined,
    ),
  ]);
  removeCloudAttachment(location);
  if (record?.phase === 'pending') takePendingConnect(location, record.generation);
  if (hostedState) removeSavedCloudProfile(location, hostedState);
  removeCloudConnection(location);
  return { daemonStateDir };
}

async function stopHostedDaemonForForget(
  location: ConnectionLocation,
  binding: CloudSessionBinding | undefined,
  record: CloudConnectionRecord | null,
  host: HostEnvironment,
  usesSavedCredentials: boolean,
): Promise<string | undefined> {
  if (!usesSavedCredentials) {
    const candidate =
      binding && binding.transport !== 'agent-device-daemon'
        ? binding
        : record
          ? { generation: record.generation }
          : undefined;
    return candidate && hasHostedPluginDaemonRegistration(location, candidate.generation, host)
      ? hostedPluginDaemonDir(location, candidate)
      : undefined;
  }
  if (!binding || binding.transport === 'agent-device-daemon') return undefined;
  const stopped = await settleWithin(
    () => stopHostedPluginDaemon(location, binding.generation, host),
    FORGET_TEARDOWN_TIMEOUT_MS,
  ).then(
    (result) => result.kind === 'settled',
    () => false,
  );
  if (!stopped) return hostedPluginDaemonDir(location, binding);
}

function removeCloudState(
  location: ConnectionLocation,
  state: RemoteConnectionState | null,
  record: CloudConnectionRecord | null,
): void {
  if (!state?.cloudSession || (record && state.cloudSession.generation !== record.generation))
    return;
  removeSavedCloudProfile(location, state);
}

function removeSavedCloudProfile(location: ConnectionLocation, state: RemoteConnectionState): void {
  removeRemoteConnectionState(location);
  removeGeneratedRemoteConfigIfUnused({
    stateDir: location.stateDir,
    remoteConfigPath: state.remoteConfigPath,
  });
}
