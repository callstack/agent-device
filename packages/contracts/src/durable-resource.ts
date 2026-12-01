import type { DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import type { JsonObject } from './json.ts';

type DurableResourceReason<K extends keyof typeof DURABLE_RESOURCE_REASONS> =
  (typeof DURABLE_RESOURCE_REASONS)[K]['reason'];

export type CleanupPendingReason = DurableResourceReason<
  | 'ownershipFenceLost'
  | 'ownerUnavailable'
  | 'transportFailed'
  | 'cleanupUnconfirmed'
  | 'manualRecoveryRequired'
  | 'runnerUpdateRequired'
>;

/**
 * Why a resource ended when its device proved the native owner gone, not only that evidence is
 * absent. `boot-ended`: the device answers for a completed boot whose kernel boot id differs from
 * the one read when the recorder was seen running (ADR 0040). An outcome without a cause proves
 * nothing about the owner.
 */
export type ResourceEndedCause = 'boot-ended';

/** A confirmed cleanup carries `cause` when the device also proved why its owner ended. */
export type CleanupOutcome =
  | Readonly<{ status: 'cleaned'; cause?: ResourceEndedCause }>
  | Readonly<{ status: 'already-missing'; cause?: ResourceEndedCause }>
  | Readonly<{
      status: 'cleanup-pending';
      reason: CleanupPendingReason;
      message?: string;
    }>;

/** A cleanup the device or process confirmed: the only evidence a terminal answer may carry. */
export type ConfirmedCleanupOutcome = Extract<
  CleanupOutcome,
  { status: 'cleaned' | 'already-missing' }
>;

/**
 * A terminal answer carries `cleanup`, the confirmed disposal of every native resource the handle
 * owned. A finish whose disposal is not confirmed answers `cleanup-pending`, even when its result
 * is already exported.
 */
export type FinishOutcome<Result> =
  | Readonly<{
      status: 'completed';
      result: Result;
      cleanup: ConfirmedCleanupOutcome;
      alreadyCompleted?: boolean;
    }>
  /**
   * The finish could not export, and the device proved why: its native owner ended. The handle has
   * already discarded what its verified evidence names, so nothing is left to retry.
   */
  | Readonly<{ status: 'ended'; cause: ResourceEndedCause; cleanup: ConfirmedCleanupOutcome }>
  | Readonly<{
      status: 'cleanup-pending';
      reason: CleanupPendingReason;
      message?: string;
    }>;

/**
 * The durable half of a stop that has not committed yet. A resource kind with mid-stop facts to keep
 * (screen recording, ADR 0024 2.3) hands its handle this so the stop can persist what just became
 * durable — a collected copy, a finished export — into its own manifest while the fence it already
 * holds is held. `learned` is the manifest's metadata as an earlier attempt left it, which is what
 * lets a retry resume instead of repeating work that would change the artifact. The facts are the
 * manifest's own JSON: the mechanics merge them and never interpret them.
 */
export type DurableCaptureProgress = Readonly<{
  record(fact: JsonObject): void;
  readonly learned: JsonObject | undefined;
}>;

/** Common lifecycle shape implemented by a facet-specific live handle contract. */
export type LiveResourceHandle<Result> = AsyncDisposable &
  Readonly<{
    /** `signal` cancels only read-only proofs a finish makes; export work runs to its own end. */
    finish(progress?: DurableCaptureProgress, signal?: AbortSignal): Promise<FinishOutcome<Result>>;
    /**
     * `signal` cancels only the read-only proof that comes before any stop or delete. Once a
     * destructive step has begun, the cleanup finishes under its own authority.
     */
    forceCleanup(signal?: AbortSignal): Promise<CleanupOutcome>;
  }>;

export type ResourceUnreattachableReason = DurableResourceReason<
  | 'descriptorInvalid'
  | 'descriptorVersionUnsupported'
  | 'ownerUnavailable'
  | 'transportNotReattachable'
  | 'ownershipFenceLost'
>;

/** The reasons a stored descriptor that does not decode is unreattachable for. */
export type DescriptorDecodeFailureReason = DurableResourceReason<
  'descriptorInvalid' | 'descriptorVersionUnsupported'
>;

/**
 * `missing` without a cause says only that nothing is left to reattach; it never settles a record
 * whose cleanup is pending. A cause is the device's proof the owner ended, and it travels with the
 * confirmed disposal of what that owner left.
 */
export type ReattachOutcome<Handle extends AsyncDisposable, Result> =
  | Readonly<{ status: 'active'; handle: Handle }>
  | Readonly<{ status: 'completed'; result: Result; cleanup: ConfirmedCleanupOutcome }>
  | Readonly<{ status: 'missing'; cause?: undefined }>
  | Readonly<{ status: 'missing'; cause: ResourceEndedCause; cleanup: ConfirmedCleanupOutcome }>
  | Readonly<{
      status: 'unreattachable';
      reason: ResourceUnreattachableReason;
      message?: string;
      /**
       * The next step this platform's own recovery supports for this refusal, when it knows one
       * that confirms disposal. Absent, a stop gives the kind's retry hint.
       */
      hint?: string;
    }>;

export function isConfirmedCleanup(outcome: CleanupOutcome): outcome is ConfirmedCleanupOutcome {
  return outcome.status === 'cleaned' || outcome.status === 'already-missing';
}

/** Shares in-flight cleanup and retains only confirmed release across cleanup and disposal. */
export function createRetryableCleanup(
  clean: (signal?: AbortSignal) => Promise<CleanupOutcome>,
  assertConfirmed: (outcome: CleanupOutcome, cause?: unknown) => void,
) {
  let cleanup: Promise<CleanupOutcome> | undefined;
  const forceCleanup = (signal?: AbortSignal): Promise<CleanupOutcome> =>
    (cleanup ??= clean(signal).then(
      (outcome) => {
        if (!isConfirmedCleanup(outcome)) cleanup = undefined;
        return outcome;
      },
      (error) => {
        cleanup = undefined;
        throw error;
      },
    ));
  return {
    forceCleanup,
    [Symbol.asyncDispose]: async () => {
      // A rejected cleanup confirms nothing, so disposal reports it as cleanup-pending.
      const { outcome, cause } = await forceCleanup().then(
        (confirmed) => ({ outcome: confirmed, cause: undefined }),
        (error: unknown) => ({
          outcome: {
            status: 'cleanup-pending',
            // Type-checked against the kernel row: a value import would make this subpath load
            // kernel errors.
            reason: 'cleanup-unconfirmed' satisfies DurableResourceReason<'cleanupUnconfirmed'>,
            // Non-Error rejections keep the facet's default message; `cause` keeps the raw value.
            message: error instanceof Error ? error.message : undefined,
          } as const,
          cause: error,
        }),
      );
      assertConfirmed(outcome, cause);
    },
  };
}
