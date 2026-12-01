import {
  type CleanupOutcome,
  type CleanupPendingReason,
  type ConfirmedCleanupOutcome,
  type DurableCaptureProgress,
  type FinishOutcome,
  type LiveResourceHandle,
  type ResourceEndedCause,
  isConfirmedCleanup,
} from '@agent-device/contracts/durable-resource';
import type { JsonObject } from '@agent-device/contracts/client';
import type { ResourceOwnershipFence } from '@agent-device/contracts/platform-runtime';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import { AppError, errorMessage, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  completedDurableCaptureError,
  withDurableCaptureResourceFence,
  type DurableCaptureOpenResourceFenceLease,
} from './fence.ts';
import type {
  DurableCaptureFinishIntent,
  DurableCaptureRecordDefinition,
  DurableCaptureSessionBinding,
} from './definition.ts';
import { capitalizeDurableCaptureLabel, durableCaptureDiagnosticPrefix } from './labels.ts';

export async function finishLiveDurableCapture<
  K extends string,
  H extends LiveResourceHandle<C>,
  C,
>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: {
    binding: DurableCaptureSessionBinding<K, H>;
    intent: DurableCaptureFinishIntent;
    confirmedMissing?: () => boolean;
    signal?: AbortSignal;
  },
  resourcePath: string,
): Promise<C | DurableCaptureEnded> {
  const active = params.binding.read();
  if (!active) throw new AppError('INVALID_ARGS', definition.messages.noActive);
  let cleanupPending = false;
  try {
    const result = await finishDurableCaptureHandle(definition, {
      handle: active.handle,
      fence: active.envelope.fence,
      resourcePath,
      intent: params.intent,
      confirmedMissing: params.confirmedMissing,
      signal: params.signal,
      onCleanupPending: () => {
        cleanupPending = true;
      },
    });
    if (!cleanupPending) params.binding.clear(active);
    return result;
  } catch (error) {
    const record = definition.store.read(resourcePath);
    if (
      !cleanupPending &&
      record.status === 'decoded' &&
      record.envelope.lifecycle === 'completed'
    ) {
      params.binding.clear(active);
    }
    throw error;
  }
}

export async function finishDurableCaptureHandle<
  K extends string,
  H extends LiveResourceHandle<C>,
  C,
>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: {
    handle: H;
    fence: ResourceOwnershipFence;
    resourcePath: string;
    intent: DurableCaptureFinishIntent;
    /** Recovery is committing this record without a stop; see `readDurableCaptureSettledByRecovery`. */
    settledByRecovery?: true;
    confirmedMissing?: () => boolean;
    /** Cancels only the read-only proofs the handle makes; see `LiveResourceHandle.finish`. */
    signal?: AbortSignal;
    onCleanupPending?(outcome: Extract<CleanupOutcome, { status: 'cleanup-pending' }>): void;
  },
): Promise<C | DurableCaptureEnded> {
  const settleIfMissing = (lease: DurableCaptureOpenResourceFenceLease<K>): void => {
    if (!params.confirmedMissing?.()) return;
    transitionCleanupOutcome(lease, { status: 'already-missing' });
    throw completedDurableCaptureError(definition.store);
  };
  return await withDurableCaptureResourceFence({
    store: definition.store,
    resourcePath: params.resourcePath,
    expected: params.fence,
    // The record this fence found committed already holds an outcome. A finish arriving after that is
    // not a failure to report: it is a caller that needs what the first finish produced, and the record
    // is the only place it can come from. A queued teardown finish that had to be refused this way
    // reported the session's export as an unreleased resource.
    onCompleted: async ({ envelope }) => {
      let cleanup: CleanupOutcome;
      try {
        cleanup = params.confirmedMissing?.()
          ? { status: 'already-missing' }
          : await params.handle.forceCleanup();
      } catch (error) {
        cleanup = {
          status: 'cleanup-pending',
          reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
          message: errorMessage(error),
        };
      }
      if (!isConfirmedCleanup(cleanup)) {
        params.onCleanupPending?.(cleanup);
        emitDiagnostic({
          level: 'warn',
          phase: `${durableCaptureDiagnosticPrefix(definition.resourceKind)}_terminal_cleanup_pending`,
          data: { resourcePath: params.resourcePath, cleanup },
        });
        if (params.intent === 'disposal') throw cleanupPendingError(definition, cleanup);
      }
      const replayed = await definition.completionFromMetadata?.(envelope.metadata, envelope);
      if (replayed !== undefined) return replayed;
      if (!isConfirmedCleanup(cleanup)) throw cleanupPendingError(definition, cleanup);
      throw completedDurableCaptureError(definition.store);
    },
    run: async (lease) => {
      // A finish that has not started device or export work writes nothing for a canceled request:
      // the record stays open, and a claim it guards stays held.
      params.signal?.throwIfAborted();
      settleIfMissing(lease);
      markCompletingDurableCapture(lease);
      const progress = createStopProgress(lease);
      let finished: { outcome: FinishOutcome<C>; metadata?: JsonObject };
      try {
        finished = definition.finishHandle
          ? await definition.finishHandle(params.handle, progress, params.signal)
          : { outcome: await params.handle.finish(progress, params.signal) };
      } catch (finishError) {
        settleIfMissing(lease);
        await respondToFailedFinish(definition, lease, params, finishError, params.intent);
        throw finishError;
      }
      const { outcome, metadata } = finished;
      transitionFinishOutcome(
        definition,
        lease,
        outcome,
        params.settledByRecovery ? { ...metadata, ...SETTLED_BY_RECOVERY_METADATA } : metadata,
      );
      if (outcome.status === 'completed') return outcome.result;
      if (outcome.status === 'ended') return { status: 'ended', cause: outcome.cause };
      const finishError = cleanupPendingError(definition, outcome);
      settleIfMissing(lease);
      await respondToFailedFinish(definition, lease, params, finishError, params.intent);
      throw finishError;
    },
  });
}

async function respondToFailedFinish<K extends string, H extends LiveResourceHandle<C>, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  lease: DurableCaptureOpenResourceFenceLease<K>,
  params: { handle: H; resourcePath: string },
  finishError: unknown,
  intent: DurableCaptureFinishIntent,
): Promise<void> {
  if (intent === 'capture' && definition.failedFinishPolicy === 'preserve-retry-material') {
    emitFailedFinishPreservedDiagnostic(definition, params, finishError);
    return;
  }
  let cleanup: CleanupOutcome;
  try {
    cleanup = await params.handle.forceCleanup();
  } catch (cleanupError) {
    const transitionError = persistCleanupPendingBestEffort(lease, cleanupError);
    emitFailedFinishCleanupDiagnostic(
      definition,
      params,
      finishError,
      cleanupError,
      transitionError,
    );
    return;
  }
  try {
    transitionCleanupOutcome(lease, cleanup);
  } catch (transitionError) {
    emitFailedFinishCleanupDiagnostic(
      definition,
      params,
      finishError,
      cleanup.status === 'cleanup-pending'
        ? (cleanup.message ?? cleanup.reason)
        : `cleanup returned ${cleanup.status}`,
      transitionError,
    );
    return;
  }
  if (isConfirmedCleanup(cleanup)) return;
  emitFailedFinishCleanupDiagnostic(definition, params, finishError, cleanup.message);
}

function persistCleanupPendingBestEffort<K extends string>(
  lease: DurableCaptureOpenResourceFenceLease<K>,
  cleanupError: unknown,
): unknown | undefined {
  try {
    transitionCleanupOutcome(lease, {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
      message: errorMessage(cleanupError),
    });
    return undefined;
  } catch (transitionError) {
    return transitionError;
  }
}

function emitFailedFinishPreservedDiagnostic<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: { resourcePath: string },
  finishError: unknown,
): void {
  emitDiagnostic({
    level: 'error',
    phase: `${durableCaptureDiagnosticPrefix(definition.resourceKind)}_finish_evidence_preserved`,
    data: {
      resourcePath: params.resourcePath,
      finishError: errorMessage(finishError),
      failedFinishPolicy: definition.failedFinishPolicy,
    },
  });
}

function emitFailedFinishCleanupDiagnostic<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: { resourcePath: string },
  finishError: unknown,
  cleanupError: unknown,
  transitionError?: unknown,
): void {
  emitDiagnostic({
    level: 'error',
    phase: `${durableCaptureDiagnosticPrefix(definition.resourceKind)}_finish_cleanup_failed`,
    data: {
      resourcePath: params.resourcePath,
      finishError: errorMessage(finishError),
      cleanupError:
        cleanupError === undefined ? 'cleanup could not be confirmed' : errorMessage(cleanupError),
      ...(transitionError === undefined ? {} : { transitionError: errorMessage(transitionError) }),
    },
  });
}

export async function forceCleanupLiveDurableCapture<
  K extends string,
  H extends LiveResourceHandle<C>,
  C,
>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: {
    binding: DurableCaptureSessionBinding<K, H>;
    resourcePath: string;
  },
): Promise<void> {
  const active = params.binding.read();
  if (!active) return;
  const outcome = await withDurableCaptureResourceFence({
    store: definition.store,
    resourcePath: params.resourcePath,
    expected: active.envelope.fence,
    // The record is settled, but the handle this caller captured is still a native resource of its
    // own: a commit through another entry point (recovery, or a finish this caller never saw) leaves
    // it live here. Signal it and report what it answers, without letting it touch the record — a
    // kind whose cleanup is already done after its own commit answers confirmed.
    onCompleted: async () => await active.handle.forceCleanup(),
    run: async (lease) => {
      markCompletingDurableCapture(lease);
      const result = await active.handle.forceCleanup();
      transitionCleanupOutcome(lease, result);
      return result;
    },
  });
  requireConfirmedDurableCaptureCleanup(definition, outcome);
  params.binding.clear(active);
}

/**
 * Removes what a persisted record points at when its native resource could not be reattached, and
 * journals that removal.
 *
 * The cleanup is destructive, so it runs inside the fence's `run`, not before it: acquiring recovery
 * authority can take long enough for another caller to commit the record, and removal that arrives
 * after that commit has nothing left to remove. The terminal branch therefore answers `already-missing`
 * — what a committed record states about its own descriptor, since the commit that produced it confirmed
 * its cleanup — and removes nothing.
 */
export async function cleanupDurableCaptureDescriptor<K extends string>(
  definition: DurableCaptureRecordDefinition<K, unknown>,
  params: {
    envelope: DurableResourceEnvelope<K>;
    resourcePath: string;
    cleanup(): Promise<CleanupOutcome>;
  },
): Promise<CleanupOutcome> {
  return await withDurableCaptureResourceFence({
    store: definition.store,
    resourcePath: params.resourcePath,
    expected: params.envelope.fence,
    onCompleted: (): CleanupOutcome => ({ status: 'already-missing' }),
    run: async (lease) => {
      const outcome = await params.cleanup();
      transitionCleanupOutcome(lease, outcome);
      return outcome;
    },
  });
}

export function transitionCleanupOutcome<K extends string>(
  lease: DurableCaptureOpenResourceFenceLease<K>,
  outcome: CleanupOutcome,
): void {
  if (isConfirmedCleanup(outcome)) {
    lease.transition('completed', {
      metadata: committedMetadata(
        lease.envelope.metadata,
        endedCauseMetadata(outcome.cause),
        outcome,
      ),
    });
    return;
  }
  lease.transition('open', {
    metadata: {
      ...(lease.envelope.metadata ?? {}),
      phase: 'cleanup-pending',
      cleanupStatus: outcome.status,
      cleanupPendingReason: outcome.reason,
      ...(outcome.message ? { cleanupPendingMessage: outcome.message } : {}),
    },
  });
}

/**
 * The metadata every commit writes. Only a confirmed cleanup resolves one an earlier attempt journaled
 * as pending: its fields go, and the record never states both. A commit without a receipt is allowed
 * only for a record that owes no cleanup.
 */
function committedMetadata(
  current: JsonObject | undefined,
  facts: JsonObject,
  cleanup: ConfirmedCleanupOutcome | undefined,
): JsonObject {
  if (cleanup === undefined && holdsPendingCleanup(current)) {
    throw new TypeError('A record whose cleanup is pending is settled only by a confirmed cleanup');
  }
  const {
    cleanupPendingReason: _reason,
    cleanupPendingMessage: _message,
    ...settled
  } = current ?? {};
  if (settled.cleanupStatus === 'cleanup-pending') delete settled.cleanupStatus;
  return {
    ...settled,
    ...facts,
    ...(cleanup === undefined ? {} : { cleanupStatus: cleanup.status }),
    phase: 'completed',
  };
}

function holdsPendingCleanup(metadata: JsonObject | undefined): boolean {
  return metadata?.cleanupStatus === 'cleanup-pending';
}

/**
 * A finish whose device proved the native owner ended. Its record is committed with that cause, so a
 * retry, and a stop after recovery settled it first, read the same answer from the record.
 */
export type DurableCaptureEnded = Readonly<{ status: 'ended'; cause: ResourceEndedCause }>;

/**
 * The completion of a kind whose handles never report an ended owner. An ended answer from one of
 * them breaks its own contract, so it is a bug, not an outcome to serve. No completion type has a
 * `status` field, so the discriminant tells the two apart.
 */
export function requireDurableCaptureCompletion<C>(result: C | DurableCaptureEnded): C {
  if (isDurableCaptureEnded(result))
    throw new TypeError('This durable capture kind cannot report an ended owner');
  return result;
}

function isDurableCaptureEnded(value: unknown): value is DurableCaptureEnded {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { status?: unknown }).status === 'ended'
  );
}

const ENDED_CAUSE_METADATA_KEY = 'endedCause';

/** What a record settled missing keeps: the device's proof that the owner ended, when it gave one. */
export function missingOutcomeMetadata(cause: ResourceEndedCause | undefined): JsonObject {
  return { recoveryStatus: 'already-missing', ...endedCauseMetadata(cause) };
}

function endedCauseMetadata(cause: ResourceEndedCause | undefined): JsonObject {
  return cause === undefined ? {} : { [ENDED_CAUSE_METADATA_KEY]: cause };
}

/**
 * The cause a committed record settled missing with. Recovery and a stop can each settle the record
 * first, so both write this key and every later caller reads the same answer from it. A record
 * settled without proof, or before the cause was kept, answers nothing.
 */
export function readDurableCaptureEndedCause(
  envelope: DurableResourceEnvelope<string>,
): ResourceEndedCause | undefined {
  if (envelope.lifecycle !== 'completed') return undefined;
  return envelope.metadata?.[ENDED_CAUSE_METADATA_KEY] === 'boot-ended' ? 'boot-ended' : undefined;
}

const SETTLED_BY_RECOVERY_KEY = 'settledByRecovery';

/** What a completed record that recovery committed without any stop keeps. */
export const SETTLED_BY_RECOVERY_METADATA: JsonObject = { [SETTLED_BY_RECOVERY_KEY]: true };

/**
 * Whether recovery, not a stop, committed this completed record. Whoever commits first decides the
 * record's facts, so a later stop never adds or removes this key.
 */
export function readDurableCaptureSettledByRecovery(
  envelope: DurableResourceEnvelope<string>,
): boolean {
  return (
    envelope.lifecycle === 'completed' && envelope.metadata?.[SETTLED_BY_RECOVERY_KEY] === true
  );
}

/**
 * Commits a record that recovery settled from what its owner answered, and answers whether the record
 * is now settled. Whoever committed the record first decides its facts: a caller is served those, and
 * this write does not overwrite them. Without `cleanup`, a record whose cleanup is pending is left
 * open, because nothing confirmed that its owed disposal happened.
 */
export async function transitionTerminalDurableCapture<K extends string>(
  store: DurableCaptureRecordDefinition<K, unknown>['store'],
  params: Readonly<{
    resourcePath: string;
    envelope: DurableResourceEnvelope<K>;
    metadata: JsonObject;
    cleanup: ConfirmedCleanupOutcome | undefined;
  }>,
): Promise<boolean> {
  return await withDurableCaptureResourceFence({
    store,
    resourcePath: params.resourcePath,
    expected: params.envelope.fence,
    onCompleted: () => true,
    run: async (lease) => {
      if (params.cleanup === undefined && holdsPendingCleanup(lease.envelope.metadata))
        return false;
      lease.transition('completed', {
        metadata: committedMetadata(lease.envelope.metadata, params.metadata, params.cleanup),
      });
      return true;
    },
  });
}

function requireConfirmedDurableCaptureCleanup(
  definition: Pick<DurableCaptureRecordDefinition<string, unknown>, 'displayName' | 'messages'>,
  outcome: CleanupOutcome,
): void {
  if (!isConfirmedCleanup(outcome)) throw cleanupPendingError(definition, outcome);
}

/** The one next step for a pending cleanup whose reason names it, whatever the capture kind. */
const CLEANUP_PENDING_REASON_HINTS: Partial<Record<CleanupPendingReason, string>> = {
  [DURABLE_RESOURCE_REASONS.ownerUnavailable.reason]:
    'Reconnect the device, then retry the same command. The record and its output are kept.',
  [DURABLE_RESOURCE_REASONS.runnerUpdateRequired.reason]:
    'Update the runner on this device to the one this agent-device version builds, or, on a ' +
    "provider's device, update that provider's integration so it can remove recording files, " +
    'then retry the same command.',
  [DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason]:
    'Retrying alone cannot settle this capture. Recover anything the message says is kept on the ' +
    'device before you remove it yourself.',
};

function cleanupPendingError(
  definition: Pick<DurableCaptureRecordDefinition<string, unknown>, 'displayName' | 'messages'>,
  outcome: Extract<CleanupOutcome, { status: 'cleanup-pending' }>,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    outcome.message ??
      `${capitalizeDurableCaptureLabel(definition.displayName)} cleanup could not be confirmed`,
    {
      reason: outcome.reason,
      cleanupStatus: outcome.status,
      retriable:
        outcome.reason !== DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason &&
        outcome.reason !== DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
      hint: CLEANUP_PENDING_REASON_HINTS[outcome.reason] ?? definition.messages.cleanupPendingHint,
    },
  );
}

export function transitionFinishOutcome<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  lease: DurableCaptureOpenResourceFenceLease<K>,
  outcome: FinishOutcome<C>,
  producerMetadata?: JsonObject,
): void {
  if (outcome.status === 'completed') {
    lease.transition('completed', {
      metadata: committedMetadata(
        lease.envelope.metadata,
        { ...definition.completionMetadata(outcome.result), ...producerMetadata },
        outcome.cleanup,
      ),
    });
    return;
  }
  if (outcome.status === 'ended') {
    lease.transition('completed', {
      metadata: committedMetadata(
        lease.envelope.metadata,
        missingOutcomeMetadata(outcome.cause),
        outcome.cleanup,
      ),
    });
    return;
  }
  transitionCleanupOutcome(lease, outcome);
}

/**
 * The manifest the stop is allowed to write into while it holds this fence (ADR 0024 2.3). What a
 * kind records is its own vocabulary; the mechanics only merge each fact into the metadata and hand
 * back what is already there, so a stop that dies mid-way leaves its own facts beside the open
 * record and the next attempt reads them instead of redoing durable work.
 */
function createStopProgress<K extends string>(
  lease: DurableCaptureOpenResourceFenceLease<K>,
): DurableCaptureProgress {
  return Object.freeze({
    learned: lease.envelope.metadata,
    record: (fact: JsonObject) => {
      lease.transition('open', { metadata: { ...(lease.envelope.metadata ?? {}), ...fact } });
    },
  });
}

/**
 * The fact that an attempt is in flight, journaled into a record this fence found open. Recovery
 * reads it to tell an abandoned attempt from one that never started, so it belongs to every entry
 * that drives a record toward completion, not to one of them.
 */
export function markCompletingDurableCapture<K extends string>(
  lease: DurableCaptureOpenResourceFenceLease<K>,
): void {
  lease.transition('open', {
    metadata: { ...(lease.envelope.metadata ?? {}), phase: 'completing' },
  });
}
