import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import {
  readRemoteConnectionState,
  removeRemoteConnectionState,
  writeRemoteConnectionState,
  type CloudSessionBinding,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  createCloudSession,
  deleteCloudSession,
  isDefinitiveCloudCreateRejection,
  lookupCloudSession,
  postCloudReadinessReceipt,
  type CloudSessionRequest,
  type CreatedCloudSession,
} from './cloud-session-api.ts';
import { ReadyTarget, type ConnectBudget } from './hosted-readiness.ts';
import {
  assertCloudRecordSession,
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_FORGET_HINT,
  CLOUD_CONNECTION_REASONS,
  admitCloudConnectionFilesForForget,
  prepareCloudConnection,
  prepareReleasedCloudConnection,
  readCloudConnection,
  readProxyFrontAttachment,
  removeCloudAttachment,
  tryWithConnectionLock,
  removeCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
  type HostedLeaseScope,
} from './cloud-connection-record.ts';
import { cloudLimrunDaemonDir, stopHostedLimrunDaemon } from './cloud-limrun.ts';
import { isLegacyCloudProfile } from './active-connection.ts';
import { releaseProxyFrontConnectionLease } from '../commands/connection-lease-transaction.ts';
import {
  hostedCloudAccountBinding,
  matchesHostedCloudAccount,
  resolveHostedCloudAccess,
  type HostedCloudAccess,
} from './cloud-access.ts';
import { removeGeneratedRemoteConfigIfUnused } from './generated-config.ts';
import { stopMetroCleanup } from '../commands/connection-metro-runtime.ts';

type GenerationPhase = 'absent' | CloudConnectionRecord['phase'];
type GenerationEvent = 'reserve' | 'stage' | 'commit' | 'close';

/**
 * The record writes one hosted generation goes through in `connect` (ADR 0040), beside the code
 * that performs them. Disconnect and expiry belong to the teardown owner.
 */
const GENERATION_TRANSITIONS = {
  absent: { reserve: 'pending' },
  pending: { reserve: 'pending', stage: 'pending', commit: 'committed', close: 'closing' },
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
  emitDiagnostic({
    level: 'debug',
    phase: 'hosted_generation_transition',
    data: { generation: next.generation, event, from, to: next.phase },
  });
  writeCloudConnection(location, next);
  return next;
}

/** The pending generation on disk, which the connect owner holds under the connection lock. */
function readPendingGeneration(
  location: ConnectionLocation,
  generation: string,
): CloudConnectionRecord {
  const record = readCloudConnection(location);
  if (record?.phase !== 'pending' || record.generation !== generation || record.brokerReleased) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  return record;
}

/** Ends what a staged generation holds: a proxy-front lease or an attachment daemon. Throws if unconfirmed. */
export type ReleaseStagedLease = (record: CloudConnectionRecord) => Promise<void>;

export type OpenedHostedGeneration = {
  record: CloudConnectionRecord;
  session: CreatedCloudSession & { binding: CloudSessionBinding };
  resumed: boolean;
};

/**
 * Reserves or resumes the generation and creates, or replays, its broker session under the same
 * key. A failure here closes the generation before it returns.
 */
export async function openHostedGeneration(options: {
  location: ConnectionLocation;
  pending: CloudConnectionRecord | null;
  request: CloudSessionRequest;
  access: HostedCloudAccess;
  budget: ConnectBudget;
  releaseStaged: ReleaseStagedLease;
}): Promise<OpenedHostedGeneration> {
  const { location, request, access, budget, releaseStaged } = options;
  let pending = options.pending;
  if (pending) {
    prepareCloudConnection(location.session, request, access.cloudBaseUrl, pending);
    await recoverPendingAccount(access, pending);
    if (await endLapsedAttempt(location, pending, access, budget, releaseStaged)) pending = null;
  }
  const prepared = prepareCloudConnection(location.session, request, access.cloudBaseUrl, pending);
  const record = writeGeneration(location, pending ? 'pending' : 'absent', 'reserve', {
    ...prepared,
    ...(pending
      ? {}
      : {
          accountBinding: hostedCloudAccountBinding(access),
          budgetMs: budget.totalMs(),
          readyBy: new Date(Date.now() + budget.remainingMs()).toISOString(),
        }),
  });
  // A resumed generation keeps its attachment and grant until it commits or releases them.
  if (!pending) removeCloudAttachment(location);
  let rejectedBeforeRetry = false;
  try {
    const session = await createCloudSession(
      access,
      request,
      {
        ...cloudAttempt(location, record),
        observeInitialRejection: () => {
          rejectedBeforeRetry = !pending;
        },
      },
      budget,
    );
    record.deadlineAt = session.binding.deadlineAt;
    writeCloudConnection(location, record);
    // No wait outlives the hosted session itself.
    budget.limitTo(budget.elapsedMs() + Math.max(0, Date.parse(record.deadlineAt) - Date.now()));
    const binding = { ...session.binding, generation: record.generation };
    return { record, session: { ...session, binding }, resumed: pending !== null };
  } catch (error) {
    await closeHostedGeneration({
      location,
      record,
      access,
      error,
      budget,
      attached: false,
      rejectedBeforeRetry,
      releaseStaged,
    });
    throw error;
  }
}

/** Saves the candidate state and grant in the private record before allocation and after it. */
export function stageHostedGeneration(
  location: ConnectionLocation,
  generation: string,
  state: RemoteConnectionState,
): void {
  const record = readPendingGeneration(location, generation);
  writeGeneration(location, 'pending', 'stage', { ...record, staged: { state } });
}

/**
 * Publishes the generation. The private record is the authoritative pointer: it commits first,
 * with the observation for the receipt, and the connection state follows. A crash between the
 * two keeps the previous binding visible until connect or disconnect rolls the commit forward.
 */
export function commitHostedGeneration(
  location: ConnectionLocation,
  ready: ReadyTarget,
  state: RemoteConnectionState,
): CloudConnectionRecord {
  const record = readPendingGeneration(location, ready.generation);
  const binding = state.cloudSession;
  if (
    !ReadyTarget.isMinted(ready) ||
    ready.sessionId !== record.id ||
    binding?.generation !== ready.generation ||
    binding.id !== ready.sessionId ||
    binding.transport !== ready.transport ||
    state.leaseId !== ready.leaseId ||
    (state.platform !== undefined && state.platform !== ready.target.platform)
  ) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  const { staged: _staged, ...rest } = record;
  const committed = writeGeneration(location, 'pending', 'commit', {
    ...rest,
    phase: 'committed',
    published: state,
    ...(ready.target.id
      ? { target: { platform: ready.target.platform, id: ready.target.id } }
      : {}),
    receipt: { elapsedMs: ready.elapsedMs },
  });
  writeRemoteConnectionState({ stateDir: location.stateDir, state });
  return committed;
}

/** Writes the published state of a committed generation that a crash left unpublished. */
export function rollForwardHostedCommit(location: ConnectionLocation): void {
  const record = readCloudConnectionQuietly(location);
  const published = record?.phase === 'committed' ? record.published : undefined;
  if (!published || published.cloudSession?.generation !== record?.generation) return;
  if (readRemoteConnectionState(location)?.cloudSession?.generation === record?.generation) return;
  writeRemoteConnectionState({ stateDir: location.stateDir, state: published });
}

/**
 * Closes an uncommitted generation. A refused create without a session is forgotten as before.
 * Otherwise the key is fenced as `closing`, the staged lease is released while its attachment
 * still exists, and the session is ended. Only a confirmed outcome removes the record; the
 * primary error stays and carries `details.cleanup`.
 */
export async function closeHostedGeneration(options: {
  location: ConnectionLocation;
  record: CloudConnectionRecord;
  access: HostedCloudAccess;
  error: unknown;
  budget: ConnectBudget;
  attached: boolean;
  rejectedBeforeRetry?: boolean;
  releaseStaged: ReleaseStagedLease;
}): Promise<void> {
  const { location, record, access, error, budget, attached } = options;
  if (!budget.signal.aborted && !attached && !invalidCreatedSession(error)) {
    if (options.rejectedBeforeRetry || (await confirmsRejectedAllocation(access, record, error))) {
      removeCloudState(location, readRemoteConnectionState(location), record);
      removeCloudConnection(location);
    }
    return;
  }
  const current = readCloudConnectionQuietly(location) ?? record;
  // A failure after publication leaves the committed generation to disconnect.
  if (current.phase === 'committed') return;
  const cleanup = await settleGeneration(location, current, access, options.releaseStaged);
  if (error instanceof AppError) error.details = { ...error.details, cleanup };
}

/** Fences the key, releases the staged lease, and ends the broker session. */
async function settleGeneration(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
  releaseStaged: ReleaseStagedLease,
): Promise<'released' | 'unconfirmed'> {
  if (record.phase === 'pending') {
    writeGeneration(location, 'pending', 'close', { ...record, phase: 'closing' });
    record.phase = 'closing';
  }
  try {
    await releaseStaged(record);
    // An empty lookup cannot rule out a late create, so only a confirmed outcome clears the key.
    const outcome = await adoptStoppedAllocation(access, record);
    if (outcome === 'unknown') return 'unconfirmed';
    if (outcome === 'active' && record.id) await deleteCloudSession(access, record.id);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'hosted_generation_cleanup_unconfirmed',
      data: { generation: record.generation, error: errorMessage(error) },
    });
    return 'unconfirmed';
  }
  removeCloudAttachment(location);
  removeCloudState(location, readRemoteConnectionState(location), record);
  removeCloudConnection(location);
  return 'released';
}

async function adoptStoppedAllocation(
  access: HostedCloudAccess,
  record: CloudConnectionRecord,
): Promise<'active' | 'ended' | 'unknown'> {
  if (record.id) return 'active';
  if (!sameHostedAccount(record, access)) return 'unknown';
  const found = await lookupCloudSession(access, record.generation);
  if (!found) return 'unknown';
  if (found.active) record.id = found.id;
  return found.active ? 'active' : 'ended';
}

/**
 * A restarted connect resumes a pending generation only within its original budget. Past it, the
 * attempt is settled and connect starts a new generation. Returns whether the attempt ended.
 */
async function endLapsedAttempt(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
  budget: ConnectBudget,
  releaseStaged: ReleaseStagedLease,
): Promise<boolean> {
  if (record.readyBy === undefined) return false;
  const readyBy = Date.parse(record.readyBy);
  if (Number.isFinite(readyBy) && readyBy > Date.now()) {
    budget.limitTo(budget.elapsedMs() + (readyBy - Date.now()));
    return false;
  }
  if ((await settleGeneration(location, record, access, releaseStaged)) !== 'released') {
    const error = cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.rollbackFailed.reason);
    error.details = { ...error.details, cleanup: 'unconfirmed' };
    throw error;
  }
  return true;
}

async function confirmsRejectedAllocation(
  access: HostedCloudAccess,
  record: CloudConnectionRecord,
  error: unknown,
): Promise<boolean> {
  if (
    record.id ||
    !sameHostedAccount(record, access) ||
    !isDefinitiveCloudCreateRejection(error) ||
    (error instanceof AppError && error.details?.status === 429)
  ) {
    return false;
  }
  try {
    const found = await lookupCloudSession(access, record.generation);
    return found?.active === false;
  } catch {
    return false;
  }
}

function sameHostedAccount(record: CloudConnectionRecord, access: HostedCloudAccess): boolean {
  return (
    record.accountBinding !== undefined && matchesHostedCloudAccount(access, record.accountBinding)
  );
}

async function recoverPendingAccount(
  access: HostedCloudAccess,
  record: CloudConnectionRecord,
): Promise<void> {
  requireMatchingAccount(access, record);
  if (record.accountBinding !== undefined) return;
  const found = await lookupRecordedAllocation(access, record);
  record.id = found.id;
  record.accountBinding = hostedCloudAccountBinding(access);
}

function requireMatchingAccount(access: HostedCloudAccess, record: CloudConnectionRecord): void {
  if (record.accountBinding !== undefined && !sameHostedAccount(record, access)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
  }
}

async function lookupRecordedAllocation(
  access: HostedCloudAccess,
  record: Pick<CloudConnectionRecord, 'generation' | 'id' | 'accountBinding'>,
) {
  const found = await lookupCloudSession(access, record.generation).catch((error: unknown) => {
    if (
      record.accountBinding !== undefined &&
      !(error instanceof AppError && error.details?.status === 404)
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

function invalidCreatedSession(error: unknown) {
  const details = error instanceof AppError ? error.details : undefined;
  return (
    details?.status === undefined &&
    (details?.reason === 'cloud_session_invalid' ||
      details?.reason === 'cloud_transport_unsupported')
  );
}

function cloudAttempt(location: ConnectionLocation, record: CloudConnectionRecord) {
  return {
    key: record.generation,
    observeId: (id: string) => {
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
): void {
  if (!record) return;
  record.phase = 'closing';
  writeCloudConnection(location, record);
}

export type CloudConnectionRelease = {
  cloudSessionId?: string;
  /** Set when a proxy front did not confirm its lease release. Its lease ends by TTL instead. */
  leaseReleaseError?: string;
};

/**
 * Returns the release failure to report, if any. A staged generation releases the grant its record
 * saved; a front without either has no lease id to release.
 */
async function releaseProxyFrontTeardownLease(
  client: AgentDeviceClient,
  location: ConnectionLocation,
  savedState: RemoteConnectionState | null,
): Promise<string | undefined> {
  const proxyFront = readProxyFrontAttachment(location);
  if (!proxyFront) return undefined;
  const state = savedState ?? stagedLeaseScope(readCloudConnectionQuietly(location));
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

function readCloudConnectionQuietly(location: ConnectionLocation): CloudConnectionRecord | null {
  try {
    return readCloudConnection(location);
  } catch {
    return null;
  }
}

/** The lease a staged generation granted, or the id it proposed when no grant was observed. */
export function stagedLeaseScope(
  record: CloudConnectionRecord | null,
): HostedLeaseScope | undefined {
  const scope = record?.staged?.state;
  const leaseId = scope?.leaseId ?? record?.hostedLeaseId;
  return scope && leaseId ? { ...scope, leaseId } : undefined;
}

/**
 * Sends the committed readiness observation once, within its short cap. An accepted or
 * definitively rejected receipt leaves the record; any other answer keeps it for later activity.
 * It never changes a command outcome.
 */
export async function sendHostedReceipt(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
  lockHeld = false,
): Promise<void> {
  if (record.phase !== 'committed' || !record.receipt || !record.id) return;
  const outcome = await postCloudReadinessReceipt(
    access,
    record.id,
    record.generation,
    record.receipt.elapsedMs,
  );
  if (outcome === 'unconfirmed') return;
  const forget = () => {
    const current = readCloudConnectionQuietly(location);
    if (current?.generation !== record.generation || !current.receipt) return;
    const { receipt: _receipt, ...rest } = current;
    writeCloudConnection(location, rest);
  };
  // A holder of the connection lock that is ending the session drops the record anyway.
  if (lockHeld) forget();
  else await tryWithConnectionLock(location, forget);
}

/** Retries a saved receipt on activity in its session, without the lock or a wait on dispatch. */
export async function retryHostedReceipt(
  location: ConnectionLocation,
  host: HostEnvironment,
): Promise<void> {
  const record = readCloudConnectionQuietly(location);
  if (record?.phase !== 'committed' || !record.receipt) return;
  const access = await resolveHostedCloudAccess({
    env: host.env,
    stateDir: location.stateDir,
    interactive: false,
    savedOrigin: record.origin,
  });
  if (!sameHostedAccount(record, access)) return;
  await sendHostedReceipt(location, record, access);
}

export async function releaseCloudConnection(options: {
  client: AgentDeviceClient;
  location: ConnectionLocation;
  state: RemoteConnectionState | null;
  record: CloudConnectionRecord | null;
  host: HostEnvironment;
}): Promise<CloudConnectionRelease> {
  const { client, location, state, record, host } = options;
  const binding = cloudBindingForTeardown(location, state, record);
  const brokerRelease = await verifyBrokerRelease({ location, record, host, binding });
  // The broker takes a first receipt only while the session runs: one bounded attempt before end.
  if (brokerRelease && record) {
    await sendHostedReceipt(location, record, brokerRelease.access, true).catch(() => undefined);
  }
  const releasedId = await releaseBrokerSession(brokerRelease);
  if (releasedId) {
    const proofRecord = record ?? (binding && prepareReleasedCloudConnection(location, binding));
    if (proofRecord) persistBrokerRelease(location, proofRecord);
  }
  markCloudConnectionClosing(location, record);
  // The lease release needs the attachment token. If it fails, the front ends the lease by TTL.
  const leaseReleaseError = await releaseProxyFrontTeardownLease(client, location, state);
  removeCloudAttachment(location);
  const daemonGeneration =
    binding?.transport === 'agent-device-daemon' ? undefined : (record ?? binding)?.generation;
  await stopHostedLimrunDaemon(location, daemonGeneration, host);
  await stopMetroCleanup(binding ? state?.metro : undefined);
  removeCloudState(location, state, record);
  return { cloudSessionId: releasedId ?? record?.id, leaseReleaseError };
}

function persistBrokerRelease(location: ConnectionLocation, record: CloudConnectionRecord): void {
  record.brokerReleased = true;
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

type VerifiedBrokerRelease = { access: HostedCloudAccess; id: string; active: boolean };

async function verifyBrokerRelease(options: {
  location: ConnectionLocation;
  record: CloudConnectionRecord | null;
  host: HostEnvironment;
  binding?: CloudSessionBinding;
}): Promise<VerifiedBrokerRelease | undefined> {
  const { location, record, host, binding } = options;
  const allocation = record ?? binding;
  if (!allocation || record?.brokerReleased) return undefined;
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
    requireMatchingAccount(access, record);
    if (record.id && record.accountBinding !== undefined) {
      return { access, id: record.id, active: true };
    }
  }
  const found = await lookupRecordedAllocation(access, allocation);
  if (record) {
    record.accountBinding ??= hostedCloudAccountBinding(access);
    record.id = found.id;
  }
  return { access, ...found };
}

async function releaseBrokerSession(target: VerifiedBrokerRelease | undefined) {
  if (target?.active) {
    try {
      await deleteCloudSession(target.access, target.id);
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
  return target?.id;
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
  if (binding && record && (binding.generation !== record.generation || binding.id !== record.id)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  return binding;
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
  const hostedState =
    state && (binding || isLegacyCloudProfile(location.stateDir, state.remoteConfigPath))
      ? state
      : null;
  if (!hasFiles && !hostedState) return null;
  const [daemonStateDir] = await Promise.all([
    stopHostedDaemonForForget(location, binding, host),
    binding?.transport === 'agent-device-daemon'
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
  if (hostedState) removeSavedCloudProfile(location, hostedState);
  removeCloudConnection(location);
  return { daemonStateDir };
}

async function stopHostedDaemonForForget(
  location: ConnectionLocation,
  binding: CloudSessionBinding | undefined,
  host: HostEnvironment,
): Promise<string | undefined> {
  if (binding?.transport !== 'limrun') return undefined;
  const stopped = await settleWithin(
    () => stopHostedLimrunDaemon(location, binding.generation, host),
    FORGET_TEARDOWN_TIMEOUT_MS,
  ).then(
    (result) => result.kind === 'settled',
    () => false,
  );
  if (!stopped) return cloudLimrunDaemonDir(location, binding);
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
