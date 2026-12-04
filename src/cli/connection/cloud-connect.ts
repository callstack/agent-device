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
} from './cloud-connection-record.ts';
import { hostedPluginDaemonDir, stopHostedPluginDaemon } from './cloud-plugin-attachment.ts';
import { isLegacyCloudProfile } from './active-connection.ts';
import { daemonLeaseReleaser, drainHostedLeases, type LeaseDrain } from './hosted-lease-release.ts';
import {
  hostedCloudAccountBinding,
  matchesHostedCloudAccount,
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

/** Reserves a new generation and creates its broker session under the generation's key. */
export async function openHostedGeneration(options: {
  location: ConnectionLocation;
  request: CloudSessionRequest;
  access: HostedCloudAccess;
  budget: ConnectBudget;
}): Promise<OpenedHostedGeneration> {
  const { location, request, access, budget } = options;
  removeCloudAttachment(location);
  const record = writeGeneration(location, 'absent', 'reserve', {
    ...prepareCloudConnection(location.session, request, access.cloudBaseUrl, null),
    accountBinding: hostedCloudAccountBinding(access),
  });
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
 * every other command admits from, with the device and the readiness observation for the receipt.
 */
export function commitHostedGeneration(
  location: ConnectionLocation,
  ready: ReadyTarget,
  state: RemoteConnectionState,
): void {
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
    receipt: { elapsedMs: ready.elapsedMs },
  });
}

/**
 * Best-effort cleanup of a generation that did not commit, after a stop, a failure, or a crash
 * found by the next connect. The lease release and the broker session end settle independently.
 * Returns `released` only when both are confirmed. It removes no files: the caller, which holds
 * the lock, forgets the generation. The lease TTL and session deadline bound what remains.
 */
export async function closeHostedGeneration(
  location: ConnectionLocation,
  access: HostedCloudAccess,
  releaseLease: (brokerEnded: () => Promise<boolean>) => Promise<void>,
): Promise<'released' | 'unconfirmed'> {
  const record = readCloudConnectionQuietly(location);
  if (!record || record.phase === 'committed') return 'released';
  if (record.phase === 'pending') {
    // The fence goes up before any cleanup step: no command uses the candidate state after this.
    writeGeneration(location, 'pending', 'close', { ...record, phase: 'closing', rollback: true });
  }
  // A confirmed end is saved at once, so a later absence of that booking counts as released.
  const brokerEnd = record.brokerReleased
    ? Promise.resolve()
    : endBrokerSession(access, record).then(() => {
        const current = readCloudConnectionQuietly(location);
        if (current?.generation === record.generation) persistBrokerRelease(location, current);
      });
  // Both run at once. The broker end can revoke the token before the release arrives; the lease
  // drain then waits for that end before it counts a refused token as released.
  const [lease, broker] = await Promise.allSettled([
    releaseLease(() =>
      brokerEnd.then(
        () => true,
        () => false,
      ),
    ),
    brokerEnd,
  ]);
  return lease.status === 'fulfilled' && broker.status === 'fulfilled' ? 'released' : 'unconfirmed';
}

/**
 * Refuses to look up an uncommitted generation with another origin or account: its recovery key
 * means nothing there, so an absent session would prove nothing.
 */
export function assertUncommittedGenerationAccess(
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): void {
  // A confirmed cloud end needs no lookup, so only local cleanup remains.
  if (record.brokerReleased) return;
  // A record saved without an account binding matches any account, as elsewhere.
  if (record.origin !== access.cloudBaseUrl) requireMatchingOrigin();
  requireMatchingAccount(access, record);
}

function requireMatchingOrigin(): never {
  throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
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

/** Ends the session by its id, or finds it by the generation key first. */
async function endBrokerSession(
  access: HostedCloudAccess,
  record: CloudConnectionRecord,
): Promise<void> {
  const id = record.id ?? (await lookupCloudSession(access, record.generation))?.id;
  if (id) await deleteCloudSession(access, id);
}

function sameHostedAccount(record: CloudConnectionRecord, access: HostedCloudAccess): boolean {
  return (
    record.accountBinding !== undefined && matchesHostedCloudAccount(access, record.accountBinding)
  );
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

export type CloudConnectionRelease = { cloudSessionId?: string };

/**
 * Drains the proxy-front leases a generation still holds, with the attachment token, through the
 * shared drain. Without a proxy front there is no front lease to release.
 */
export async function drainProxyFrontLeases(options: {
  client: AgentDeviceClient;
  location: ConnectionLocation;
  state: RemoteConnectionState | null;
  brokerEnded: () => Promise<boolean>;
  timeoutMs?: number;
  select?: Parameters<typeof drainHostedLeases>[0]['select'];
}): Promise<LeaseDrain> {
  const { client, location, timeoutMs } = options;
  const proxyFront = readProxyFrontAttachment(location);
  if (!proxyFront) return { confirmed: true, outstanding: [] };
  const route = {
    daemonBaseUrl: proxyFront.daemonBaseUrl,
    daemonAuthToken: proxyFront.daemonAuthToken,
    daemonTransport: 'http' as const,
  };
  return await drainHostedLeases({
    ...options,
    release: daemonLeaseReleaser(client, route, timeoutMs),
  });
}

/** The refusal of a teardown that would drop a lease the front has not confirmed released. */
export function leaseReleaseUnconfirmed(drain: LeaseDrain): AppError {
  return new AppError('COMMAND_FAILED', 'The proxy front did not confirm the lease release.', {
    reason: CLOUD_CONNECTION_REASONS.leaseReleaseUnconfirmed.reason,
    leaseIds: drain.outstanding,
    ...(drain.error ? { cause: drain.error } : {}),
    hint: `Retry agent-device disconnect --session <name> once the proxy front is reachable. ${CLOUD_CONNECTION_FORGET_HINT}`,
  });
}

function readCloudConnectionQuietly(location: ConnectionLocation): CloudConnectionRecord | null {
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
    record.receipt.elapsedMs,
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

/** The longest a command waits at exit for the receipt; a later delivery retries it. */
const RECEIPT_EXIT_CAP_MS = 1_000;

/** Sends the receipt within the exit cap. It never fails the caller. */
export async function sendReceiptWithin(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): Promise<void> {
  await settleWithin(() => sendHostedReceipt(location, record, access), RECEIPT_EXIT_CAP_MS).catch(
    () => undefined,
  );
}

/** Retries a saved receipt on activity in its session, without the lock or a wait on dispatch. */
export async function retryHostedReceipt(
  location: ConnectionLocation,
  host: HostEnvironment,
): Promise<void> {
  const record = readCloudConnectionQuietly(location);
  if (record?.phase !== 'committed' || !record.receipt) return;
  const send = async () => {
    const access = await resolveHostedCloudAccess({
      env: host.env,
      stateDir: location.stateDir,
      interactive: false,
      savedOrigin: record.origin,
    });
    if (sameHostedAccount(record, access)) await sendHostedReceipt(location, record, access);
  };
  await settleWithin(send, RECEIPT_EXIT_CAP_MS).catch(() => undefined);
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
  // The broker takes a first receipt only while the session runs: one capped attempt before end.
  if (brokerRelease && record) await sendReceiptWithin(location, record, brokerRelease.access);
  const releasedId = await releaseBrokerSession(brokerRelease);
  if (releasedId) {
    const proofRecord = record ?? (binding && prepareReleasedCloudConnection(location, binding));
    if (proofRecord) persistBrokerRelease(location, proofRecord);
  }
  markCloudConnectionClosing(location, record);
  // The lease release needs the attachment token, so local state stays until every lease is
  // confirmed released. An ended booking takes the lease's authority with it.
  const brokerEnded = !!releasedId || !!readCloudConnectionQuietly(location)?.brokerReleased;
  const drain = await drainProxyFrontLeases({
    client,
    location,
    state,
    brokerEnded: async () => brokerEnded,
  });
  if (!drain.confirmed) throw leaseReleaseUnconfirmed(drain);
  removeCloudAttachment(location);
  const daemonGeneration =
    binding?.transport === 'agent-device-daemon' ? undefined : (record ?? binding)?.generation;
  await stopHostedPluginDaemon(location, daemonGeneration, host);
  await stopMetroCleanup(binding ? state?.metro : undefined);
  removeCloudState(location, state, record);
  return { cloudSessionId: releasedId ?? record?.id };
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
          () =>
            drainProxyFrontLeases({
              client,
              location,
              state: hostedState,
              brokerEnded: async () => false,
            }),
          FORGET_TEARDOWN_TIMEOUT_MS,
        ).catch(() => undefined)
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
