// What a process lock records and reports. Types only, so the module adds nothing at run time.
import type { OwnerLiveness } from './owner-identity.ts';

export type ProcessLockOwner = {
  pid: number;
  startTime: string | null;
  acquiredAtMs: number;
  /** An optional label for contenders. It grants no authority over the lock. */
  purpose?: string;
};

/**
 * One acquisition of a lock. The token says which: two records can name the same process
 * and still be different claims on the same path, which is what a release and a reclaim
 * have to tell apart.
 */
export type ProcessLockOwnerRecord = ProcessLockOwner & {
  claimToken: string | null;
  /**
   * Which loading of this module issued the claim. A pid names a process, not a copy of this file:
   * two bundles of it in one process share the pid and the start time, and only one of them holds
   * the other's tokens. Absent on a record written before claims carried an issuer.
   */
  claimIssuerId?: string;
};

/** Gives a lock back. Rejects when the lock is standing and this process cannot prove it owns it. */
export type ProcessLockRelease = () => Promise<void>;

export type ProcessLockUnheldState =
  | Readonly<{ state: 'absent' | 'publishing' }>
  | Readonly<{
      state: 'unproven';
      reason: 'non-directory' | 'owner-unwritten' | 'owner-unreadable';
    }>;

/** What the lock directory records, without a judgment of whether its owner still runs. */
export type ProcessLockReading =
  | ProcessLockUnheldState
  | Readonly<{ state: 'held'; owner: ProcessLockOwner }>;

export type ProcessLockInspection =
  | ProcessLockUnheldState
  | Readonly<{ state: 'held'; owner: ProcessLockOwner; liveness: OwnerLiveness }>;

export type ProcessLockAcquisition = Readonly<{
  assertHeld(): void;
  release: ProcessLockRelease;
}>;

export type ProcessLockAttempt =
  | Readonly<{ status: 'acquired'; acquisition: ProcessLockAcquisition }>
  | Readonly<{ status: 'busy' | 'unproven'; inspection: ProcessLockInspection }>;
